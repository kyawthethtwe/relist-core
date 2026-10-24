import { MigrationInterface, QueryRunner } from 'typeorm';

// Clearing all favourites deleted the rows but never decremented
// product.favoriteCount, so existing counts can be too high. Favouriting now
// moves the counter only when a row is really added or removed; this resets
// it once to the real number of favourites.
export class RecountProductFavorites1792800100001
  implements MigrationInterface
{
  name = 'RecountProductFavorites1792800100001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "product" AS p
        SET "favoriteCount" = c."total"
        FROM (
          SELECT p2."id", COUNT(f."id")::int AS "total"
          FROM "product" AS p2
          LEFT JOIN "user_favourite" AS f ON f."productId" = p2."id"
          GROUP BY p2."id"
        ) AS c
        WHERE c."id" = p."id" AND p."favoriteCount" IS DISTINCT FROM c."total"`,
    );
  }

  public down(): Promise<void> {
    // The old counts were wrong, so there is nothing to restore
    return Promise.resolve();
  }
}
