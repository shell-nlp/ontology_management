import { randomUUID } from "node:crypto";
import { And, In, LessThanOrEqual, MoreThanOrEqual, type FindOptionsWhere } from "typeorm";
import { DataSourceEntity, PlatformSettingEntity, AuditEntryEntity, PlatformUserEntity, ensurePlatformSchema, jsonValue, platformRepo, repoIn, withAdvisoryLock, withPlatformTransaction } from "@/lib/infrastructure/persistence/postgres";
import { BUILTIN_EMBEDDED_TARGET_ID } from "@/lib/infrastructure/graph/types";
import { effectivePermissions, type Permission } from "@/lib/platform/permissions";
import { RoleEntity } from "@/lib/infrastructure/persistence/postgres/entities";

/**
 * 平台库（PostgreSQL）的数据访问。
 *
 * **这一层现在只负责"业务口径"，SQL 全部交给 TypeORM**（2026-09-19 用户要求：
 * "操作数据库一定要用 ORM，不能直接写 SQL"）。表结构在
 * `@/lib/infrastructure/persistence/postgres/migrations`，实体在同一技术层的 `entities.ts`，
 * 这里只做查询编排与领域类型转换。
 *
 * 换库 / 换存储实现时改的是 `@/lib/infrastructure/persistence/postgres` 里的 `type` 与 advisory lock，
 * 本文件与所有调用点都不需要动。
 */

/**
 * 平台账号。**权限不在人身上，在角色上**（2026-10-09 RBAC）：
 * 用户只挂一个 `roleId`，角色才是一组权限点。
 */
export type PlatformUser = {
  id: string;
  /** 登录账号。 */
  username: string;
  /** 展示名；为空时界面回退显示账号。 */
  displayName: string | null;
  /** 邮箱：个人信息，可空。 */
  email: string | null;
  roleId: string;
  roleName: string;
  permissions: Permission[];
  disabled: boolean;
  password_hash: string;
};

/** 不含密码的那一份（会话、列表、审计筛选用）。 */
export type PlatformUserView = Omit<PlatformUser, "password_hash">;

export { ensurePlatformSchema, withAdvisoryLock, withPlatformTransaction };

/**
 * 角色 → 它的权限集。**每次取用户都要走这里**，这就是"改角色立刻生效"的实现方式：
 * 权限只在库里存一份（角色上），不缓存到会话或进程里。
 *
 * 不放 `@/lib/users` 是为了避免循环 import（那个模块反过来要用本文件的 repo 工具）。
 */
async function roleSnapshot(roleId: string): Promise<{ id: string; name: string; permissions: Permission[] } | null> {
  const repo = await platformRepo(RoleEntity);
  const role = await repo.findOne({ where: { id: roleId } });
  if (!role) return null;
  // `effectivePermissions` 里对内置 admin 直接返回全部权限点（用户口径：admin 拥有所有权限）。
  return { id: role.id, name: role.name, permissions: effectivePermissions(role.id, role.permissions) };
}

/**
 * 按 id 取当前有效用户（连角色与权限一起，**每次请求都会走这里**）。
 *
 * 三种情况都返回 null，调用方一律当"这个令牌不认了"：用户不存在（删了）、
 * **被停用**（`disabled_at` 非空）、角色被删（外键是 RESTRICT，正常不会有，防御性判断）。
 * 因为每次都回库，"停用立刻生效"不需要等令牌过期。
 */
export async function findSessionUser(id: string): Promise<PlatformUserView | null> {
  const repo = await platformRepo(PlatformUserEntity);
  const user = await repo.findOne({ where: { id } });
  if (!user) return null;
  if (user.disabledAt) return null;
  const role = await roleSnapshot(user.roleId);
  if (!role) return null;
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    email: user.email,
    roleId: role.id,
    roleName: role.name,
    permissions: role.permissions,
    disabled: false,
  };
}

/** 按账号取账号（含密码哈希）：登录用。账号大小写不敏感。 */
export async function findUserByUsername(username: string): Promise<PlatformUser | null> {
  const repo = await platformRepo(PlatformUserEntity);
  const user = await repo.findOne({ where: { username: username.trim().toLowerCase() } });
  if (!user) return null;
  const role = await roleSnapshot(user.roleId);
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    email: user.email,
    roleId: user.roleId,
    roleName: role?.name ?? "",
    permissions: role?.permissions ?? [],
    disabled: Boolean(user.disabledAt),
    password_hash: user.passwordHash,
  };
}

/** 用户总数：首次启动引导用。 */
export async function countUsers(): Promise<number> {
  const repo = await platformRepo(PlatformUserEntity);
  return repo.count();
}

/** 建用户（引导流程与用户管理都用它）。默认给 `admin` 角色 —— 只有平台首次装配会走默认值。 */
export async function insertUser(input: { id?: string; username: string; displayName?: string | null; email?: string | null; passwordHash: string; roleId?: string }) {
  const repo = await platformRepo(PlatformUserEntity);
  const id = input.id ?? randomUUID();
  await repo.insert({
    id,
    username: input.username.trim().toLowerCase(),
    displayName: input.displayName?.trim() || null,
    email: input.email?.trim().toLowerCase() || null,
    passwordHash: input.passwordHash,
    roleId: input.roleId ?? "admin",
    disabledAt: null,
  });
  return id;
}

export async function writeAuditEntry(input: {
  actorId?: string;
  targetId?: string;
  action: string;
  details?: Record<string, unknown>;
}) {
  // 虚拟入口不在 graph_targets 中；审计表的 FK 只引用真实受管目标。
  const virtualTarget = input.targetId === BUILTIN_EMBEDDED_TARGET_ID;
  const details = virtualTarget ? { ...input.details, virtualTargetId: input.targetId } : (input.details ?? {});
  const versionId = typeof details.versionId === "string" ? details.versionId : null;
  const repo = await platformRepo(AuditEntryEntity);
  await repo.insert({
    id: randomUUID(),
    actorId: input.actorId ?? null,
    targetId: virtualTarget ? null : (input.targetId ?? null),
    action: input.action,
    versionId,
    details: jsonValue(details),
  });
}

export type AuditEntry = {
  id: string;
  actorId: string | null;
  /** 操作人称呼：展示名优先，否则登录账号。 */
  actorName: string | null;
  targetId: string | null;
  action: string;
  details: Record<string, unknown>;
  createdAt: string;
};

/**
 * 读审计记录。动作的决策记录（干跑 / 执行 / 被拦截）也走这张表，
 * 因此按 action 前缀过滤就能同时服务"审计"和"决策记录"两个界面。
 *
 * 版本过滤走 `version_id` 这一列（写入时从 details 里提出来），不再在查询里拆 jsonb。
 */
export async function listAuditEntries(input: { targetId: string; actions?: string[]; versionId?: string; limit?: number }): Promise<AuditEntry[]> {
  const limit = Math.min(200, Math.max(1, Math.floor(input.limit ?? 50)));
  const repo = await platformRepo(AuditEntryEntity);
  const query = repo.createQueryBuilder("a")
    .select("a.id", "id")
    .addSelect("a.actor_id", "actorId")
    .addSelect("a.target_id", "targetId")
    .addSelect("a.action", "action")
    .addSelect("a.details", "details")
    .addSelect("a.created_at", "createdAt")
    .where("a.target_id = :targetId", { targetId: input.targetId })
    .orderBy("a.created_at", "DESC")
    .limit(limit);
  if (input.actions?.length) query.andWhere("a.action IN (:...actions)", { actions: input.actions });
  if (input.versionId) query.andWhere("a.version_id = :versionId", { versionId: input.versionId });
  const rows = await query.getRawMany<{
    id: string;
    actorId: string | null;
    targetId: string | null;
    action: string;
    details: Record<string, unknown> | null;
    createdAt: Date | string;
  }>();
  /*
   * 操作人称呼**单独查一次**，不联表。
   *
   * `leftJoin(PlatformUserEntity, "u", …)` 在 TypeORM 1.x 上会走到"把目标类当关系实例化"那条路，
   * 实测直接报 `Class constructor PlatformUserEntity cannot be invoked without 'new'`（审计与决策
   * 列表整页 400）；改传表名字符串则被当成别名，报 `"ontology_platform" alias was not found`。
   * 审计一页最多 200 行、操作人就那么几个，一次 `In(ids)` 查询比联表更省心。
   */
  const actorIds = [...new Set(rows.map((row) => row.actorId).filter((id): id is string => Boolean(id)))];
  const actors = actorIds.length ? await (await platformRepo(PlatformUserEntity)).find({ where: { id: In(actorIds) } }) : [];
  const nameOf = new Map(actors.map((actor) => [actor.id, actor.displayName?.trim() || actor.username]));
  return rows.map((row) => ({
    id: row.id,
    actorId: row.actorId,
    actorName: row.actorId ? nameOf.get(row.actorId) ?? null : null,
    targetId: row.targetId,
    action: row.action,
    details: row.details ?? {},
    createdAt: new Date(row.createdAt).toISOString(),
  }));
}

/**
 * 全平台审计列表（U2）。与 `listAuditEntries` 的区别只有一点：**不要求 targetId**
 * —— 那个是"某个版本 / 某个动作的决策记录"，这个是"整个平台发生过的操作"。
 *
 * 过滤、排序、分页都交给 TypeORM 的 `findAndCount`，不写 SQL；
 * `total` 是同一组过滤条件下的**精确总数**（审计是平台库自己的小表，不像业务表那样要估算）。
 */
export async function listPlatformAudit(input: {
  /** 动作码白名单；不传 = 不按动作过滤。 */
  actions?: string[];
  actorId?: string;
  targetId?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
}): Promise<{ entries: AuditEntry[]; total: number }> {
  const limit = Math.min(200, Math.max(1, Math.floor(input.limit ?? 50)));
  const offset = Math.max(0, Math.floor(input.offset ?? 0));
  const where: FindOptionsWhere<AuditEntryEntity> = {};
  if (input.actions?.length) where.action = In(input.actions);
  if (input.actorId) where.actorId = input.actorId;
  if (input.targetId) where.targetId = input.targetId;
  if (input.from && input.to) where.createdAt = And(MoreThanOrEqual(input.from), LessThanOrEqual(input.to));
  else if (input.from) where.createdAt = MoreThanOrEqual(input.from);
  else if (input.to) where.createdAt = LessThanOrEqual(input.to);

  const repo = await platformRepo(AuditEntryEntity);
  const [rows, total] = await repo.findAndCount({ where, order: { createdAt: "DESC" }, take: limit, skip: offset });
  // 操作人称呼与 listAuditEntries 一样**单独查一次**，不联表（TypeORM 1.x 联表会炸，见那边的注释）。
  const actorIds = [...new Set(rows.map((row) => row.actorId).filter((id): id is string => Boolean(id)))];
  const actors = actorIds.length ? await repoIn(repo.manager, PlatformUserEntity).find({ where: { id: In(actorIds) } }) : [];
  const nameOf = new Map(actors.map((actor) => [actor.id, actor.displayName?.trim() || actor.username]));
  return {
    entries: rows.map((row) => ({
      id: row.id,
      actorId: row.actorId,
      actorName: row.actorId ? nameOf.get(row.actorId) ?? null : null,
      targetId: row.targetId,
      action: row.action,
      details: (row.details as Record<string, unknown> | null) ?? {},
      createdAt: new Date(row.createdAt).toISOString(),
    })),
    total,
  };
}


/** 平台用户清单：审计页的"操作人"筛选用它（用户数量很小，整表取回即可）。 */
export async function listPlatformUsers(): Promise<{ id: string; name: string }[]> {
  const repo = await platformRepo(PlatformUserEntity);
  const rows = await repo.find({ order: { username: "ASC" } });
  return rows.map((row) => ({ id: row.id, name: row.displayName?.trim() || row.username }));
}

/**
 * 账号身份清单：只回答"这个账号是谁、还在不在"（不含密码，也不带权限点）。
 *
 * 用途是 MCP 访问令牌的归属回显与校验 —— 令牌上的 `ownerUserId` 要显示成账号称呼，
 * 并且账号被停用 / 删除之后，它名下的令牌要立刻变成"不能用"。
 * 口径与 `findSessionUser` 一致（停用即视为不可用），只是这里一次取全部账号，避免一条令牌查一次库。
 */
export async function listUserIdentities(): Promise<{ id: string; username: string; displayName: string | null; email: string | null; roleName: string; disabled: boolean }[]> {
  const repo = await platformRepo(PlatformUserEntity);
  const roles = new Map((await (await platformRepo(RoleEntity)).find()).map((role) => [role.id, role.name]));
  const rows = await repo.find({ order: { username: "ASC" } });
  return rows.map((row) => ({
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    email: row.email,
    roleName: roles.get(row.roleId) ?? "",
    disabled: Boolean(row.disabledAt),
  }));
}

/**
 * 平台级设置：一段 JSON 存在库里，按 key 取。
 *
 * 与「问答配置」的区别：那几个数是**浏览器本地**的偏好（一台机器一套），
 * 而工具开关要影响服务端 —— MCP 端点在外部客户端手里，模型看不到浏览器，
 * 所以这类"跟着部署走"的设置必须落在平台库上。
 */
export async function readPlatformSetting<T>(key: string): Promise<T | null> {
  const repo = await platformRepo(PlatformSettingEntity);
  const row = await repo.findOne({ where: { key } });
  return (row?.value as T) ?? null;
}

export async function writePlatformSetting<T>(key: string, value: T, updatedBy?: string): Promise<T> {
  const repo = await platformRepo(PlatformSettingEntity);
  // upsert：主键冲突时覆盖值与更新人，等价于原来的 ON CONFLICT DO UPDATE。
  await repo.upsert({ key, value: jsonValue(value), updatedBy: updatedBy ?? null, updatedAt: new Date() }, ["key"]);
  return value;
}

/**
 * 删掉一条平台设置（不存在就当删成功）。
 *
 * 用在"覆盖 → 回到继承"这种语义上：例如某个本体的工具开关覆盖要撤销、
 * 让它重新跟着全局走 —— 写一个空值做不到这件事（空值是"这个本体明确什么都不关"）。
 */
export async function deletePlatformSetting(key: string): Promise<void> {
  const repo = await platformRepo(PlatformSettingEntity);
  await repo.delete({ key });
}

/**
 * 数据资源的**结构缓存**，落在 `data_sources.catalog` 这一列（用户要求复用这张表）。
 *
 * 两个桶：
 * - `catalog`：表 / 视图清单，按范围分片（登记的模式、或"*"=看全库）。
 * - `views`：某张表 / 视图的字段清单与样本行，按「模式.表@行数」分片。
 *
 * 只存，不判断新鲜度 —— "什么时候该回源库"由调用方决定（现在只有用户点刷新才回）。
 */
export type DataSourceCatalogEntry = { fetchedAt: string };
export type DataSourceCatalogCache = {
  catalog?: Record<string, DataSourceCatalogEntry & { objects?: unknown[] }>;
  views?: Record<string, DataSourceCatalogEntry & { fields?: unknown[]; preview?: unknown }>;
};

export async function readDataSourceCatalogCache(sourceId: string): Promise<DataSourceCatalogCache> {
  const repo = await platformRepo(DataSourceEntity);
  const row = await repo.findOne({ where: { id: sourceId }, select: { id: true, catalog: true } });
  const value = row?.catalog;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as DataSourceCatalogCache) : {};
}

/**
 * 合并写入：只覆盖这次给到的分片，别的分片原样留着。
 * 用 `FOR UPDATE` 锁住这一行再做读-改-写，效果与原来 SQL 里的 `||` 合并一致：
 * 并发写进来的另一张表不会被这次写覆盖掉。
 */
export async function writeDataSourceCatalogCache(
  sourceId: string,
  patch: { catalog?: NonNullable<DataSourceCatalogCache["catalog"]>; views?: NonNullable<DataSourceCatalogCache["views"]> },
): Promise<void> {
  await withPlatformTransaction(async (manager) => {
    const repo = repoIn(manager, DataSourceEntity);
    const row = await repo.findOne({ where: { id: sourceId }, lock: { mode: "pessimistic_write" } });
    if (!row) return;
    const current = row.catalog && typeof row.catalog === "object" && !Array.isArray(row.catalog) ? (row.catalog as DataSourceCatalogCache) : {};
    await repo.update({ id: sourceId }, {
      catalog: jsonValue({
        ...current,
        ...(patch.catalog ? { catalog: { ...(current.catalog ?? {}), ...patch.catalog } } : {}),
        ...(patch.views ? { views: { ...(current.views ?? {}), ...patch.views } } : {}),
      }),
    });
  });
}

/** 清掉一个数据资源的全部结构缓存（改连接信息时用：换了库还拿旧结构就是错的）。 */
export async function clearDataSourceCatalogCache(sourceId: string): Promise<void> {
  const repo = await platformRepo(DataSourceEntity);
  await repo.update({ id: sourceId }, { catalog: {} });
}
