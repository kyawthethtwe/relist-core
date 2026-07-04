import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCategorySlug1768520123456 implements MigrationInterface {
  name = 'AddCategorySlug1768520123456';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "category" ADD "slug" character varying`,
    );
    await queryRunner.query(`
      WITH normalized AS (
        SELECT
          id,
          trim(both '-' from regexp_replace(lower(name), '[^a-z0-9]+', '-', 'g')) AS base_slug
        FROM "category"
      ),
      numbered AS (
        SELECT
          id,
          CASE
            WHEN base_slug = '' THEN 'category'
            ELSE base_slug
          END AS safe_slug,
          row_number() OVER (
            PARTITION BY CASE WHEN base_slug = '' THEN 'category' ELSE base_slug END
            ORDER BY id
          ) AS rn
        FROM normalized
      )
      UPDATE "category" c
      SET slug = CASE WHEN n.rn = 1 THEN n.safe_slug ELSE n.safe_slug || '-' || n.rn::text END
      FROM numbered n
      WHERE c.id = n.id
    `);
    await queryRunner.query(
      `ALTER TABLE "category" ALTER COLUMN "slug" SET NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_category_slug" ON "category" ("slug")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_category_slug"`);
    await queryRunner.query(`ALTER TABLE "category" DROP COLUMN "slug"`);
  }
}
