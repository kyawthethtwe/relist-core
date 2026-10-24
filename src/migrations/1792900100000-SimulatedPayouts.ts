import { MigrationInterface, QueryRunner } from 'typeorm';

// Seller payouts are simulated like delivery: the daily delivery run stamps
// paidOutAt on delivered lines once their return window has closed.
export class SimulatedPayouts1792900100000 implements MigrationInterface {
  name = 'SimulatedPayouts1792900100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ADD "paidOutAt" TIMESTAMP`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transaction_item" DROP COLUMN "paidOutAt"`,
    );
  }
}
