import { MigrationInterface, QueryRunner } from 'typeorm';

export class TrackRefunds1792800000000 implements MigrationInterface {
  name = 'TrackRefunds1792800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transaction" ADD "refundedAmount" numeric NOT NULL DEFAULT '0'`,
    );
    await queryRunner.query(`ALTER TABLE "transaction" ADD "paidAt" TIMESTAMP`);
    // Deliberately not backfilled: the ship-by rule applies only to orders
    // paid after it went live, and the cron skips rows where this is null
    await queryRunner.query(
      `ALTER TABLE "transaction" ADD "shipByDeadline" TIMESTAMP`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ADD "refundedAt" TIMESTAMP`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" ADD "refundAmount" numeric`,
    );

    // Until now a refund was always the whole order: every line got its
    // money back, at the time the refund metadata recorded (or the row's last
    // update when it is missing)
    await queryRunner.query(
      `UPDATE "transaction" SET "refundedAmount" = "totalAmount" WHERE "paymentStatus" = 'refunded'`,
    );
    await queryRunner.query(
      `UPDATE "transaction_item" item SET "refundedAt" = parent."updatedAt", "refundAmount" = item."totalPrice" FROM "transaction" parent WHERE parent.id = item."transactionId" AND parent."paymentStatus" = 'refunded'`,
    );

    // paymentMetadata is a text column. It is parsed here rather than cast
    // to jsonb in SQL, where a single malformed row would abort the whole
    // migration.
    const rows = (await queryRunner.query(
      `SELECT id, "paymentStatus", "paymentMetadata" FROM "transaction" WHERE "paymentMetadata" IS NOT NULL`,
    )) as { id: string; paymentStatus: string; paymentMetadata: string }[];

    const paid: { id: string; at: string }[] = [];
    const refunded: { id: string; at: string }[] = [];
    for (const row of rows) {
      const metadata = parseMetadata(row.paymentMetadata);
      const paidAt = toIsoTimestamp(metadata.paidAt);
      if (paidAt) paid.push({ id: row.id, at: paidAt });

      const refund = metadata.refund as Record<string, unknown> | undefined;
      const refundedAt = toIsoTimestamp(refund?.refundedAt);
      if (row.paymentStatus === 'refunded' && refundedAt) {
        refunded.push({ id: row.id, at: refundedAt });
      }
    }

    // The stored timestamps are ISO strings in UTC; the columns hold UTC
    // wall-clock time, as the app writes them on a UTC server
    if (paid.length) {
      await queryRunner.query(
        `UPDATE "transaction" t SET "paidAt" = (v.at AT TIME ZONE 'UTC') FROM unnest($1::uuid[], $2::timestamptz[]) AS v(id, at) WHERE t.id = v.id`,
        [paid.map((row) => row.id), paid.map((row) => row.at)],
      );
    }
    if (refunded.length) {
      await queryRunner.query(
        `UPDATE "transaction_item" item SET "refundedAt" = (v.at AT TIME ZONE 'UTC') FROM unnest($1::uuid[], $2::timestamptz[]) AS v(id, at) WHERE item."transactionId" = v.id`,
        [refunded.map((row) => row.id), refunded.map((row) => row.at)],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transaction_item" DROP COLUMN "refundAmount"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction_item" DROP COLUMN "refundedAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transaction" DROP COLUMN "shipByDeadline"`,
    );
    await queryRunner.query(`ALTER TABLE "transaction" DROP COLUMN "paidAt"`);
    await queryRunner.query(
      `ALTER TABLE "transaction" DROP COLUMN "refundedAmount"`,
    );
  }
}

function parseMetadata(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function toIsoTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}
