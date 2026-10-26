import { MigrationInterface, QueryRunner } from 'typeorm';

// Slims the catalogue down to what the app shows or searches.
//
// Product: nothing reads coordinates (nearby search is gone), the
// negotiable/urgent/warranty/available-until flags, or the 3D model URL, so
// they go. isAvailable was never set to false. Model and year bought become
// the "Model" and "Year bought" specs, and the reason for selling is
// appended to the description, so a listing loses no text a buyer could see.
// The location index goes too: location is only matched with ILIKE '%…%',
// which a btree can't serve.
//
// Category: no description or image is shown anywhere.
//
// Image: photos only ever belong to a product, so the polymorphic
// type/entityId/entityType columns go and productId is required. Rows that
// belong to no product (category or profile uploads) are deleted; their
// Cloudinary files are not.
export class SlimCatalog1793000000000 implements MigrationInterface {
  name = 'SlimCatalog1793000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Existing specs win over the folded columns. The old seed tagged its
    // listings with seeded/seededAt, which would show up as specs.
    await queryRunner.query(`
      UPDATE "product" SET "attributes" = NULLIF(
        jsonb_strip_nulls(jsonb_build_object(
          'Model', NULLIF(btrim("model"), ''),
          'Year bought', "yearOfPurchase"::text
        )) || (COALESCE("attributes", '{}'::jsonb) - 'seeded' - 'seededAt'),
        '{}'::jsonb
      )
      WHERE NULLIF(btrim("model"), '') IS NOT NULL
        OR "yearOfPurchase" IS NOT NULL
        OR "attributes" ?| array['seeded', 'seededAt']
    `);
    await queryRunner.query(`
      UPDATE "product"
      SET "description" = "description" || E'\\n\\nReason for selling: ' || btrim("reasonForSelling")
      WHERE NULLIF(btrim("reasonForSelling"), '') IS NOT NULL
    `);

    // Images uploaded through the old generic routes carried only entityId
    await queryRunner.query(`
      UPDATE "image" SET "productId" = "entityId"::uuid
      WHERE "productId" IS NULL
        AND "entityType" = 'product'
        AND "entityId" IN (SELECT "id"::text FROM "product")
    `);
    await queryRunner.query(`DELETE FROM "image" WHERE "productId" IS NULL`);

    await queryRunner.query(
      `DROP INDEX "public"."IDX_57a492798e0b9b59df6fd6de74"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_3cbcabdb0a2b87ee77a3175483"`,
    );

    await queryRunner.query(`ALTER TABLE "category" DROP COLUMN "description"`);
    // Left over from the first schema: no entity has mapped it for a long time,
    // so databases built some other way may not have it
    await queryRunner.query(
      `ALTER TABLE "category" DROP COLUMN IF EXISTS "image"`,
    );

    await queryRunner.query(`ALTER TABLE "image" DROP COLUMN "alt"`);
    await queryRunner.query(`ALTER TABLE "image" DROP COLUMN "width"`);
    await queryRunner.query(`ALTER TABLE "image" DROP COLUMN "height"`);
    await queryRunner.query(`ALTER TABLE "image" DROP COLUMN "format"`);
    await queryRunner.query(`ALTER TABLE "image" DROP COLUMN "type"`);
    await queryRunner.query(`DROP TYPE "public"."image_type_enum"`);
    await queryRunner.query(`ALTER TABLE "image" DROP COLUMN "entityId"`);
    await queryRunner.query(`ALTER TABLE "image" DROP COLUMN "entityType"`);
    await queryRunner.query(
      `ALTER TABLE "image" ALTER COLUMN "productId" SET NOT NULL`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_c6eb61588205e25a848ba6105c" ON "image" ("productId") `,
    );

    for (const column of [
      'latitude',
      'longitude',
      'isNegotiable',
      'model',
      'yearOfPurchase',
      'hasWarranty',
      'warrantyExpiration',
      'reasonForSelling',
      'isUrgentSale',
      'availableUntil',
      'isAvailable',
      'modelUrl',
    ]) {
      await queryRunner.query(`ALTER TABLE "product" DROP COLUMN "${column}"`);
    }
  }

  // Restores the columns and moves model, year bought and the reason for
  // selling back out where up() put them. Everything else dropped comes
  // back empty, and deleted images stay deleted.
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "product" ADD "modelUrl" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "isAvailable" boolean NOT NULL DEFAULT true`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "availableUntil" TIMESTAMP`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "isUrgentSale" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "reasonForSelling" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "warrantyExpiration" TIMESTAMP`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "hasWarranty" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "yearOfPurchase" integer`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "model" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "isNegotiable" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "longitude" double precision`,
    );
    await queryRunner.query(
      `ALTER TABLE "product" ADD "latitude" double precision`,
    );

    await queryRunner.query(`
      UPDATE "product" SET
        "model" = "attributes"->>'Model',
        "yearOfPurchase" = CASE
          WHEN "attributes"->>'Year bought' ~ '^[0-9]{4}$'
          THEN ("attributes"->>'Year bought')::integer
        END,
        "attributes" = NULLIF("attributes" - 'Model' - 'Year bought', '{}'::jsonb)
      WHERE "attributes" ?| array['Model', 'Year bought']
    `);
    await queryRunner.query(`
      UPDATE "product" SET
        "reasonForSelling" = substring("description" from E'\\n\\nReason for selling: (.*)$'),
        "description" = regexp_replace("description", E'\\n\\nReason for selling: .*$', '')
      WHERE "description" ~ E'\\n\\nReason for selling: '
    `);

    await queryRunner.query(
      `DROP INDEX "public"."IDX_c6eb61588205e25a848ba6105c"`,
    );
    await queryRunner.query(
      `ALTER TABLE "image" ALTER COLUMN "productId" DROP NOT NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "image" ADD "entityType" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "image" ADD "entityId" character varying`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."image_type_enum" AS ENUM('product', 'profile', 'category', 'banner', 'other')`,
    );
    await queryRunner.query(
      `ALTER TABLE "image" ADD "type" "public"."image_type_enum" NOT NULL DEFAULT 'other'`,
    );
    await queryRunner.query(
      `ALTER TABLE "image" ADD "format" character varying`,
    );
    await queryRunner.query(`ALTER TABLE "image" ADD "height" integer`);
    await queryRunner.query(`ALTER TABLE "image" ADD "width" integer`);
    await queryRunner.query(`ALTER TABLE "image" ADD "alt" character varying`);
    await queryRunner.query(`
      UPDATE "image" SET "type" = 'product', "entityType" = 'product', "entityId" = "productId"::text
    `);

    await queryRunner.query(
      `ALTER TABLE "category" ADD "image" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "category" ADD "description" character varying`,
    );

    await queryRunner.query(
      `CREATE INDEX "IDX_3cbcabdb0a2b87ee77a3175483" ON "product" ("location") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_57a492798e0b9b59df6fd6de74" ON "image" ("entityType", "entityId") `,
    );
  }
}
