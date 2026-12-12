// server/plugins/shortage-cache.ts
import { bumpShortageVersion } from "~~/server/infrastructure/shortage-cache";

/**
 * 物料缺口快照失效钩子
 *
 * 任何会改变库存 / 订单 / BOM / 采购数据的接口都是写请求，
 * 因此统一在"写请求成功返回后"打一次版本号，避免在十几个业务入口逐个埋点导致漏失效。
 */
export default defineNitroPlugin((nitroApp) => {
  nitroApp.hooks.hook("afterResponse", async (event, response) => {
    const method = (event.method ?? "").toUpperCase();
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return;

    const path = event.path ?? "";
    if (!path.startsWith("/api/")) return;

    // 与业务数据无关的写请求（登录/刷新令牌/验证码）不触发失效
    if (path.startsWith("/api/auth/") || path.startsWith("/api/captcha")) return;

    // 写操作失败时不失效，避免无意义的重算
    const status = Number((response as any)?.status ?? 200);
    if (Number.isFinite(status) && status >= 400) return;

    await bumpShortageVersion();
  });
});
