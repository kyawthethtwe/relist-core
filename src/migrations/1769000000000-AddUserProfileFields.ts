import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUserProfileFields1769000000000 implements MigrationInterface {
  name = 'AddUserProfileFields1769000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "user" ADD "avatarUrl" character varying`,
    );
    await queryRunner.query(`ALTER TABLE "user" ADD "address" jsonb`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "user" DROP COLUMN "address"`);
    await queryRunner.query(`ALTER TABLE "user" DROP COLUMN "avatarUrl"`);
  }
}
