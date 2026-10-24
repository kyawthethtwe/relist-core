import { MigrationInterface, QueryRunner } from 'typeorm';

// Delivery is simulated (DeliverySimulationService): the item status `paid`
// becomes `processing` (paid, waiting for the 11:00 dispatch), returns add
// `return_requested` and `returned`, and the 7-day ship-by deadline goes away
// because nothing waits on a seller to ship any more.
export class SimulatedDelivery1792900000000 implements MigrationInterface {
  name = 'SimulatedDelivery1792900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_item_status_enum" RENAME TO "transaction_item_status_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transaction_item_status_enum" AS ENUM('pending', 'processing', 'shipped', 'delivered', 'cancelled', 'expired', 'return_requested', 'returned')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" TYPE "public"."transaction_item_status_enum" USING (CASE WHEN "status"::text = 'paid' THEN 'processing' ELSE "status"::text END)::"public"."transaction_item_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transaction_item_status_enum_old"`,
    );

    await queryRunner.query(
      `ALTER TABLE "transaction_item" ADD "returnRequestedAt" TIMESTAMP`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ADD "returnReason" character varying(500)`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" DROP COLUMN "shipByDeadline"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transaction" ADD "shipByDeadline" TIMESTAMP`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" DROP COLUMN "returnReason"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" DROP COLUMN "returnRequestedAt"`,
    );

    // The old type has no return statuses. Both were delivered first, and a
    // returned line keeps its refundedAt/refundAmount, so delivered is the
    // closest old value.
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_item_status_enum" RENAME TO "transaction_item_status_enum_new"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transaction_item_status_enum" AS ENUM('pending', 'paid', 'shipped', 'delivered', 'cancelled', 'expired')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" TYPE "public"."transaction_item_status_enum" USING (CASE "status"::text WHEN 'processing' THEN 'paid' WHEN 'return_requested' THEN 'delivered' WHEN 'returned' THEN 'delivered' ELSE "status"::text END)::"public"."transaction_item_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transaction_item_status_enum_new"`,
    );
  }
}
