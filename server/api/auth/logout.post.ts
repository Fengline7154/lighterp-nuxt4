import { redis } from "~~/server/infrastructure/redis";

export default defineEventHandler(async (event) => {
  const sessionId = getCookie(event, "session_id");
  if (sessionId) {
    try {
      await redis["session"].del(sessionId);
    } catch {
      // Redis 不可用时仍视为登出成功，至少清除本地 Cookie
    }
  }

  deleteCookie(event, "refresh_token", { path: "/" });
  deleteCookie(event, "csrf_token", { path: "/" });
  return { success: true };
});
