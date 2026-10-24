import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddEmailVerification1792800201000 implements MigrationInterface {
  name = 'AddEmailVerification1792800201000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // Existing accounts start unverified (null), like new signups
    await queryRunner.query(
      `ALTER TABLE "user" ADD "emailVerifiedAt" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" ADD "emailVerificationTokenHash" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" ADD "emailVerificationExpiresAt" TIMESTAMP WITH TIME ZONE`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" ADD "pendingEmail" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" ADD "emailChangeTokenHash" character varying`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" ADD "emailChangeExpiresAt" TIMESTAMP WITH TIME ZONE`,
    );
    // The link endpoints find the account by token hash
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_user_email_verification_token" ON "user" ("emailVerificationTokenHash") `,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_user_email_change_token" ON "user" ("emailChangeTokenHash") `,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP INDEX "public"."IDX_user_email_change_token"`,
    );
    await queryRunner.query(
      `DROP INDEX "public"."IDX_user_email_verification_token"`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" DROP COLUMN "emailChangeExpiresAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" DROP COLUMN "emailChangeTokenHash"`,
    );
    await queryRunner.query(`ALTER TABLE "user" DROP COLUMN "pendingEmail"`);
    await queryRunner.query(
      `ALTER TABLE "user" DROP COLUMN "emailVerificationExpiresAt"`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" DROP COLUMN "emailVerificationTokenHash"`,
    );
    await queryRunner.query(`ALTER TABLE "user" DROP COLUMN "emailVerifiedAt"`);
  }
}
