// server/infrastructure/shortage-cache.ts
import { createRedisClient, type IRedisClient } from "./redis";

/**
 * 物料缺口快照缓存（基础层）
 *
 * 失效策略：版本号 + 懒计算 + TTL 兜底
 * - 读：先取版本号，再取 `shortage:snap:{版本号}`；未命中则调用方重算并回写
 * - 写：任何变更接口成功后由 Nitro afterResponse 钩子调用 bumpShortageVersion()
 * - 兜底：快照带 TTL，即使版本号漏 bump 也不会长期读到陈旧数据
 */
const VERSION_KEY = "shortage:ver";
const SNAPSHOT_PREFIX = "shortage:snap:";
/** 快照兜底过期时间（秒） */
const SNAPSHOT_TTL = 120;

export interface ShortageSnapshotEntry {
  productId: string;
  demand: string;
  stock: string;
  reserved: string;
  inTransit: string;
  shortage: string;
  expectedShortage: string;
  sources: Array<{ orderCode: string; demand: string; source: string }>;
}

export interface ShortageSnapshot {
  entries: ShortageSnapshotEntry[];
  totalOrders: number;
}

let cacheClient: IRedisClient | null = null;

/** 延迟创建客户端，避免在未挂载 cache 命名空间时于模块加载期抛错 */
const getCache = (): IRedisClient => {
  cacheClient ??= createRedisClient("cache");
  return cacheClient;
};

/**
 * 读取版本号与快照
 * @returns 读取失败（如 Redis 不可用）返回 null，调用方应退化为直接计算
 */
export async function readShortageSnapshot(): Promise<{
  version: string;
  snapshot: ShortageSnapshot | null;
} | null> {
  try {
    const cache = getCache();
    const version = (await cache.get<string>(VERSION_KEY)) ?? "0";
    const snapshot = await cache.get<ShortageSnapshot>(
      `${SNAPSHOT_PREFIX}${version}`,
    );
    return { version, snapshot: snapshot ?? null };
  } catch {
    return null;
  }
}

/**
 * 回写快照
 * @param version 读取阶段拿到的版本号；写入期间若版本已变化，该快照会成为孤儿键，
 *                下一次读取会自然回源，不会造成"旧数据被标记为新版本"
 */
export async function writeShortageSnapshot(
  version: string,
  snapshot: ShortageSnapshot,
): Promise<void> {
  try {
    await getCache().set(`${SNAPSHOT_PREFIX}${version}`, snapshot, SNAPSHOT_TTL);
  } catch {
    // 缓存写入失败不影响业务
  }
}

/** 使快照失效（变更接口成功后调用） */
export async function bumpShortageVersion(): Promise<void> {
  try {
    await getCache().set(VERSION_KEY, String(Date.now()));
  } catch {
    // 缓存失效失败不影响业务
  }
}
