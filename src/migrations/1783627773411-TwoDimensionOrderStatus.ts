import { MigrationInterface, QueryRunner } from 'typeorm';

export class TwoDimensionOrderStatus1783627773411
  implements MigrationInterface
{
  name = 'TwoDimensionOrderStatus1783627773411';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transaction" RENAME COLUMN "status" TO "paymentStatus"`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_status_enum" RENAME TO "transaction_paymentstatus_enum"`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_paymentstatus_enum" RENAME TO "transaction_paymentstatus_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transaction_paymentstatus_enum" AS ENUM('pending', 'paid', 'cancelled', 'expired', 'refunded')`,
    );
    // Backfill: fulfillment states collapse to their payment truth before
    // the cast to the new enum (which no longer has these values)
    await queryRunner.query(
      `UPDATE "transaction" SET "paymentStatus" = 'paid' WHERE "paymentStatus" IN ('shipping', 'completed')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" ALTER COLUMN "paymentStatus" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" ALTER COLUMN "paymentStatus" TYPE "public"."transaction_paymentstatus_enum" USING "paymentStatus"::"text"::"public"."transaction_paymentstatus_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" ALTER COLUMN "paymentStatus" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transaction_paymentstatus_enum_old"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "commissionRate" SET DEFAULT '0.05'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_item_status_enum" RENAME TO "transaction_item_status_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transaction_item_status_enum" AS ENUM('pending', 'paid', 'shipped', 'delivered', 'cancelled', 'expired')`,
    );
    // Backfill: PROCESSING is removed from the lifecycle; fold into PAID
    await queryRunner.query(
      `UPDATE "transaction_item" SET "status" = 'paid' WHERE "status" = 'processing'`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" TYPE "public"."transaction_item_status_enum" USING "status"::"text"::"public"."transaction_item_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transaction_item_status_enum_old"`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."transaction_item_status_enum_old" AS ENUM('pending', 'paid', 'processing', 'shipped', 'delivered', 'cancelled', 'expired')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" TYPE "public"."transaction_item_status_enum_old" USING "status"::"text"::"public"."transaction_item_status_enum_old"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "status" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transaction_item_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_item_status_enum_old" RENAME TO "transaction_item_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ALTER COLUMN "commissionRate" SET DEFAULT 0.05`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transaction_paymentstatus_enum_old" AS ENUM('pending', 'paid', 'shipping', 'completed', 'cancelled', 'refunded', 'expired')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" ALTER COLUMN "paymentStatus" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" ALTER COLUMN "paymentStatus" TYPE "public"."transaction_paymentstatus_enum_old" USING "paymentStatus"::"text"::"public"."transaction_paymentstatus_enum_old"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" ALTER COLUMN "paymentStatus" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transaction_paymentstatus_enum"`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_paymentstatus_enum_old" RENAME TO "transaction_paymentstatus_enum"`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transaction_paymentstatus_enum" RENAME TO "transaction_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" RENAME COLUMN "paymentStatus" TO "status"`,
    );
  }
}
