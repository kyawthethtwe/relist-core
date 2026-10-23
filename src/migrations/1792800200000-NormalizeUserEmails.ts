import { MigrationInterface, QueryRunner } from 'typeorm';

// Must match normalizeEmail (src/users/normalize-email.ts) as of this
// migration: the point is that stored addresses equal what sign-in looks up.
// Inlined so a later change there can't rewrite what this migration did.
const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export class NormalizeUserEmails1792800200000 implements MigrationInterface {
  name = 'NormalizeUserEmails1792800200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    const users = (await queryRunner.query(
      `SELECT "id", "email" FROM "user"`,
    )) as { id: string; email: string }[];

    const byNormalized = new Map<string, { id: string; email: string }[]>();
    for (const user of users) {
      const key = normalizeEmail(user.email);
      byNormalized.set(key, [...(byNormalized.get(key) ?? []), user]);
    }

    // Two rows that normalize to the same address are separate accounts that
    // would merge under one login. Which one survives is a judgement call
    // (orders, listings and payouts hang off both), so stop and say which
    // rows need a person to look at them rather than pick one.
    const collisions = [...byNormalized.entries()].filter(
      ([, rows]) => rows.length > 1,
    );
    if (collisions.length > 0) {
      const details = collisions
        .map(
          ([normalized, rows]) =>
            `  ${normalized}: ${rows
              .map((row) => `${JSON.stringify(row.email)} (id ${row.id})`)
              .join(', ')}`,
        )
        .join('\n');
      throw new Error(
        `NormalizeUserEmails: ${collisions.length} email address(es) are shared by accounts that differ only by case or surrounding whitespace. ` +
          `Change or merge these accounts by hand, then run the migration again:\n${details}`,
      );
    }

    // No collisions means no normalized address equals another row's current
    // one, so the unique constraint holds after every single update
    for (const user of users) {
      const normalized = normalizeEmail(user.email);
      if (normalized !== user.email) {
        await queryRunner.query(
          `UPDATE "user" SET "email" = $1 WHERE "id" = $2`,
          [normalized, user.id],
        );
      }
    }

    // With every address stored lowercased, the existing unique constraint
    // is case-insensitive in effect; the check keeps it that way for writes
    // that bypass UsersService (scripts, manual SQL)
    await queryRunner.query(
      `ALTER TABLE "user" ADD CONSTRAINT "CHK_user_email_normalized" CHECK ("email" = lower(btrim("email")))`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // The original casing is gone; only the constraint can be undone
    await queryRunner.query(
      `ALTER TABLE "user" DROP CONSTRAINT "CHK_user_email_normalized"`,
    );
  }
}
