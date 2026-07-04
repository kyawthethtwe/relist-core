import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddProductModelUrl1783112623502 implements MigrationInterface {
  name = 'AddProductModelUrl1783112623502';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_category_slug"`);
    await queryRunner.query(
      `ALTER TABLE "product" ADD "modelUrl" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "category" ADD CONSTRAINT "UQ_cb73208f151aa71cdd78f662d70" UNIQUE ("slug")`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "commissionRate" SET DEFAULT '0.05'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "commissionRate" SET DEFAULT 0.05`,
    );
    await queryRunner.query(
      `ALTER TABLE "category" DROP CONSTRAINT "UQ_cb73208f151aa71cdd78f662d70"`,
    );
    await queryRunner.query(`ALTER TABLE "product" DROP COLUMN "modelUrl"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_category_slug" ON "category" ("slug") `,
    );
  }
}
