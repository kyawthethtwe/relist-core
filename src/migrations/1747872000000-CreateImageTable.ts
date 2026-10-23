import { MigrationInterface, QueryRunner } from 'typeorm';

// The Image entity replaced ProductImage ("product_image") without a
// migration of its own: existing databases got the "image" table from the
// old synchronize setting. A database built only from migrations therefore
// failed at AddProductImageRelation1768506999372, which alters "image".
//
// Everything here is IF NOT EXISTS, so on a database that already has the
// table this is a no-op. "productId" is left out on purpose; that later
// migration adds it.
export class CreateImageTable1747872000000 implements MigrationInterface {
  name = 'CreateImageTable1747872000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_type t
          JOIN pg_namespace n ON n.oid = t.typnamespace
          WHERE t.typname = 'image_type_enum' AND n.nspname = 'public'
        ) THEN
          CREATE TYPE "public"."image_type_enum" AS ENUM('product', 'profile', 'category', 'banner', 'other');
        END IF;
      END
      $$`);
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "image" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "url" character varying NOT NULL, "publicId" character varying, "alt" character varying, "isMain" boolean NOT NULL DEFAULT false, "order" integer NOT NULL DEFAULT '0', "width" integer, "height" integer, "format" character varying, "type" "public"."image_type_enum" NOT NULL DEFAULT 'other', "entityId" character varying, "entityType" character varying, "createdAt" TIMESTAMP NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_d6db1ab4ee9ad9dbe86c64e4cc3" PRIMARY KEY ("id"))`,
    );
  }

  public down(): Promise<void> {
    // Deliberately does nothing. On an existing database up() changed
    // nothing, yet this migration runs last there, so `migration:revert`
    // would pick it first: dropping the table would delete every listing
    // photo.
    return Promise.resolve();
  }
}
