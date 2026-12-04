import type { QueryRunner } from "typeorm";

/**
 * 账号登录（2026-12-04 用户口径）：登录用普通账号，邮箱只是个人信息；另加一个可选的展示名。
 *
 * - `username`：登录账号，必填且唯一；老账号按邮箱 @ 前面那段回填，重名的追加 id 后缀。
 * - `display_name`：界面展示用，可空；为空时界面回退显示 `username`。
 * - `email`：改成可空，不再承担登录身份。
 */
export class UserAccountAndDisplayName0018 {
  name = "UserAccountAndDisplayName0018";

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("ALTER TABLE ontology_platform.users ADD COLUMN IF NOT EXISTS username TEXT");
    await queryRunner.query("ALTER TABLE ontology_platform.users ADD COLUMN IF NOT EXISTS display_name TEXT");

    // 老账号回填：邮箱前缀；没有邮箱的用 id 兜底，保证 username 非空。
    await queryRunner.query(`
      UPDATE ontology_platform.users
         SET username = LOWER(COALESCE(NULLIF(SPLIT_PART(email, '@', 1), ''), 'user-' || SUBSTR(id, 1, 8)))
       WHERE username IS NULL
    `);
    // 邮箱前缀可能重名：保留最早的一条，其余的追加 id 前缀，确保唯一索引建得起来。
    await queryRunner.query(`
      WITH ranked AS (
        SELECT id, username, ROW_NUMBER() OVER (PARTITION BY username ORDER BY created_at, id) AS rn
          FROM ontology_platform.users
         WHERE username IS NOT NULL
      )
      UPDATE ontology_platform.users u
         SET username = u.username || '-' || SUBSTR(u.id, 1, 8)
        FROM ranked r
       WHERE u.id = r.id AND r.rn > 1
    `);

    await queryRunner.query("ALTER TABLE ontology_platform.users ALTER COLUMN username SET NOT NULL");
    await queryRunner.query("CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON ontology_platform.users (username)");
    await queryRunner.query("ALTER TABLE ontology_platform.users ALTER COLUMN email DROP NOT NULL");

    await queryRunner.query("COMMENT ON COLUMN ontology_platform.users.username IS '登录账号，唯一，存小写。'");
    await queryRunner.query("COMMENT ON COLUMN ontology_platform.users.display_name IS '展示名，可空；为空时界面显示 username。'");
    await queryRunner.query("COMMENT ON COLUMN ontology_platform.users.email IS '邮箱，仅作个人信息，可空；不再用于登录。'");
  }
}
