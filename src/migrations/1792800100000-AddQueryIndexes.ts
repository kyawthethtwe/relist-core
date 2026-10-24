import { MigrationInterface, QueryRunner } from 'typeorm';

// Indexes for the lookups that scanned whole tables: a buyer's orders, the
// expiry and auto-delivery sweeps, a seller's and a listing's order items,
// an order's items (Postgres doesn't index foreign keys on its own), and
// every image lookup by owning entity. Names are TypeORM's generated ones,
// matching the @Index decorators on the entities.
export class AddQueryIndexes1792800100000 implements MigrationInterface {
  name = 'AddQueryIndexes1792800100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE INDEX "IDX_aacf953c5f80f657412a844da7" ON "transaction" ("buyerId", "paymentStatus") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_aea480ffc05bc6d7f22c2c21f2" ON "transaction" ("paymentStatus", "expiresAt") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_2705caeb66a0fa4505f53f04e8" ON "transaction_item" ("transactionId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_54a31fc529b2cc985acb99b88c" ON "transaction_item" ("productId", "status") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_e8c2fe9b5b160f37189ec81d96" ON "transaction_item" ("sellerId", "status") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_19dbda1109e0a7dba11dfaf750" ON "transaction_item" ("status", "shippedAt") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_57a492798e0b9b59df6fd6de74" ON "image" ("entityType", "entityId") `,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_57a492798e0b9b59df6fd6de74"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_19dbda1109e0a7dba11dfaf750"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_e8c2fe9b5b160f37189ec81d96"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_54a31fc529b2cc985acb99b88c"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_2705caeb66a0fa4505f53f04e8"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_aea480ffc05bc6d7f22c2c21f2"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_aacf953c5f80f657412a844da7"`,
    );
  }
}
