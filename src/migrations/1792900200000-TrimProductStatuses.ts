import { MigrationInterface, QueryRunner } from 'typeorm';

// Nothing ever set `pending_review` (there is no review step) or `expired`
// (there is no expiry job), so both leave the listing status enum. A listing
// that somehow holds one is hidden, which keeps it off the public pages just
// as those statuses did.
export class TrimProductStatuses1792900200000 implements MigrationInterface {
  name = 'TrimProductStatuses1792900200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."product_status_enum" RENAME TO "product_status_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."product_status_enum" AS ENUM('active', 'sold', 'hidden', 'reserved')`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ALTER COLUMN "status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ALTER COLUMN "status" TYPE "public"."product_status_enum" USING (CASE WHEN "status"::text IN ('pending_review', 'expired') THEN 'hidden' ELSE "status"::text END)::"public"."product_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ALTER COLUMN "status" SET DEFAULT 'active'`,
    );
    await queryRunner.query(`DROP TYPE "public"."product_status_enum_old"`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."product_status_enum" RENAME TO "product_status_enum_new"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."product_status_enum" AS ENUM('active', 'sold', 'hidden', 'pending_review', 'reserved', 'expired')`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ALTER COLUMN "status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ALTER COLUMN "status" TYPE "public"."product_status_enum" USING "status"::"text"::"public"."product_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ALTER COLUMN "status" SET DEFAULT 'active'`,
    );
    await queryRunner.query(`DROP TYPE "public"."product_status_enum_new"`);
  }
}
