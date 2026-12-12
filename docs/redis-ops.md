# Redis 部署与容灾清单（B 档）

> 适用范围：单厂试点的云端单实例部署（Linux + nginx 反向代理 + pm2 进程守护 + PostgreSQL 每日 02:00 备份、保留 7 天）。
> 目标：用**最低运维复杂度**换到"可接受的故障表现"——中断可控、数据不丢、故障现象可读。
> **不做**：主从 / 哨兵 / 集群 / 多可用区自动切换。

---

## 0. 先明确 Redis 在本系统中的角色

| 用途 | 命名空间(db) | 是否硬依赖 | Redis 不可用时的表现 |
|---|---|---|---|
| 登录会话 | `session`(0) | **是** | 无法登录、已登录用户失效，API 返回 503 |
| 验证码 | `captcha`(1) | 是（登录前置） | 验证码接口返回 503 |
| 登录安全计数 | `security`(2) | 否（已降级） | 不计数、不拦截，登录不被阻断 |
| 缺口快照缓存 | `cache`(3) | 否（已降级） | 退回实时计算，功能正常 |

结论：**Redis 是本系统的会话存储，不是纯缓存**。因此容灾的核心是"持久化 + 快速恢复 + 故障表现清晰"，而不是"自动切换"。

---

## 1. 目标指标

| 故障 | 期望 RPO（丢多少） | 期望 RTO（多久恢复） |
|---|---|---|
| Redis 进程崩溃 | ≤ 1 秒（AOF everysec） | 秒级（`systemctl restart` + AOF 重放） |
| 服务器宕机 / 磁盘损坏 | 至多 1 天（每日快照） | 10–30 分钟（恢复备份 + 重启） |

> 若 Redis 重启时**没有 AOF**，所有会话丢失 → 全员重新登录。这是可接受的故障表现，但必须写进运维说明。

---

## 2. 部署形态

- **单实例 + AOF + 每日快照**（本文默认方案）。
- 若云厂商提供"主从版/多可用区版"且与单机版价差很小，可顺手升级——它属于"花钱买 RTO"，不算过度设计。
- 与应用同机部署时 `bind 127.0.0.1`；若分离部署，绑内网 IP 并在安全组中只放行应用机。

---

## 3. redis.conf 关键参数

> 按 README 记录，试点环境为 Redis **6.0.16**；下列参数 6.x 与 7.x 通用，7.x 的 AOF 目录名差异见第 4 节。

```conf
# ---------- 持久化（最重要） ----------
appendonly yes
appendfsync everysec
aof-use-rdb-preamble yes
save 900 1
save 300 10
save 60 10000
dir /var/lib/redis

# ---------- 内存与淘汰（关键：绝不淘汰会话） ----------
maxmemory 512mb
maxmemory-policy noeviction

# ---------- 网络与安全 ----------
bind 127.0.0.1
protected-mode yes
requirepass <强随机密码>        # 必须与 NUXT_REDIS_URL 中的密码一致
port 6379
timeout 0
tcp-keepalive 300
databases 16                    # 本系统使用 db0~db3

# ---------- 日志与慢查询 ----------
logfile /var/log/redis/redis-server.log
slowlog-log-slower-than 10000
slowlog-max-len 128

# ---------- 可选：禁用高危命令 ----------
# 注意：rename 后 CONFIG GET 等运维命令也会失效，监控脚本需相应调整
# rename-command FLUSHALL ""
# rename-command FLUSHDB ""
```

### 为什么 `maxmemory-policy` 必须是 `noeviction`

本系统把 `session / captcha / security / cache` 放在**同一个实例的 4 个 db**，而淘汰策略是**实例级**的、不分 db。
若沿用默认 `allkeys-lru`，缓存或验证码把内存顶上去时，**可能淘汰 session key** → 用户随机掉线，且极难排查。
`noeviction` 下写入会失败（应用侧已降级），但不会静默丢会话。

同时 `cache` 的键都带 120 秒 TTL，正常不会持续膨胀。

---

## 4. 备份与恢复

### 4.1 备份（与 PostgreSQL 的 02:00 任务错开 5 分钟）

`/usr/local/bin/backup-redis.sh`：

```bash
#!/usr/bin/env bash
set -euo pipefail

BACKUP_DIR=/var/backups/redis
DATE=$(date +%F_%H%M)
PASS='<你的密码>'
mkdir -p "$BACKUP_DIR"

# 1) 触发一次 RDB 落盘（不阻塞 AOF）
redis-cli -a "$PASS" --no-auth-warning BGSAVE || true
sleep 5

# 2) 备份 RDB（全量快照，恢复最稳）
if [ -f /var/lib/redis/dump.rdb ]; then
  cp -f /var/lib/redis/dump.rdb "$BACKUP_DIR/dump-$DATE.rdb"
fi

# 3) 备份 AOF（Redis 6.x 为单文件 appendonly.aof；Redis 7.x 为 appendonlydir/ 目录）
if [ -f /var/lib/redis/appendonly.aof ]; then
  tar -czf "$BACKUP_DIR/aof-$DATE.tar.gz" -C /var/lib/redis appendonly.aof
elif [ -d /var/lib/redis/appendonlydir ]; then
  tar -czf "$BACKUP_DIR/aof-$DATE.tar.gz" -C /var/lib/redis appendonlydir
fi

# 4) 保留 7 天
find "$BACKUP_DIR" -type f -mtime +7 -delete

echo "[$(date -Is)] redis backup done: $BACKUP_DIR"
```

`/etc/cron.d/erp-backup`（与数据库任务并列）：

```cron
# 数据库：每日 02:00（现有任务保持不动）
0 2 * * * postgres /usr/local/bin/backup-pg.sh
# Redis：每日 02:05，保留 7 天
5 2 * * * root /usr/local/bin/backup-redis.sh >> /var/log/redis-backup.log 2>&1
```

给脚本加执行权限：`chmod +x /usr/local/bin/backup-redis.sh`。

### 4.2 恢复（手动）

**关键前提：`appendonly yes` 时 Redis 启动只读 AOF，会忽略 `dump.rdb`。** 所以恢复 AOF 优先。

```bash
# 0) 先停应用写入，避免恢复过程中被改写
pm2 stop <你的应用名>

# 1) 停 Redis
sudo systemctl stop redis-server     # 或 redis

# 2) 保留现场
sudo mv /var/lib/redis/appendonly.aof /var/lib/redis/appendonly.aof.broken.$(date +%F_%H%M) 2>/dev/null || true
sudo mv /var/lib/redis/appendonlydir  /var/lib/redis/appendonlydir.broken.$(date +%F_%H%M)   2>/dev/null || true

# 3) 恢复（二选一）
#    A. 用 AOF 备份（数据最新）
sudo tar -xzf /var/backups/redis/aof-<DATE>.tar.gz -C /var/lib/redis
#    B. 或用 RDB 快照（需临时关闭 AOF，见下）
#       sudo cp /var/backups/redis/dump-<DATE>.rdb /var/lib/redis/dump.rdb

# 4) 权限与启动
sudo chown -R redis:redis /var/lib/redis
sudo systemctl start redis-server
redis-cli -a '<密码>' --no-auth-warning ping

# 5) 起应用
pm2 start <你的应用名>
```

> 若只能用 RDB 恢复：临时把 `appendonly` 改成 `no` 启动，确认数据后再改回 `yes` 并执行 `redis-cli CONFIG REWRITE`，避免直接混用两种文件。

### 4.3 恢复演练（建议每季度一次）

1. `systemctl stop redis-server`
2. 按 4.2 用昨天备份恢复
3. 打开系统 → 确认能登录、库存/缺料数据正常
4. 记录实际耗时，更新本文档的 RTO 估计

---

## 5. 应用侧配合（A 档已完成，无需再改代码）

代码层面已完成降级，故障表现如下：

| 场景 | 现在的行为 |
|---|---|
| Redis 完全不可用 | 页面**仍能打开**（初始化闸门回退查库）；业务 API 返回 **503「认证服务暂不可用」**；登录返回 **503「会话服务暂不可用」**；验证码返回 **503**；缺口计算自动退回实时计算，功能正常 |
| 限流/计数类命令失败 | 放行、不计数、不阻断（登录、改密、改联系方式、刷新令牌、登出均可继续） |
| 单条命令超时 | 认证类返回 503；缓存类静默降级 |
| Redis 恢复 | 若数据来自 AOF，会话延续；若数据丢失，用户需重新登录（预期行为） |

环境变量：`NUXT_REDIS_URL=redis://:<密码>@127.0.0.1:6379`（各命名空间的 db 由 `nuxt.config.ts` 指定，URL 里不要写 db 号）。

---

## 6. pm2 与 nginx 注意点

**pm2**

- 建议 fork 单实例；若用 cluster 多实例，会话在 Redis 中共享，无影响。
- `max_memory_restart: '1500M'`，避免内存泄漏拖垮整机。
- 日志轮转：`pm2 install pm2-logrotate`，保留 7 天。
- **不要因为出现 503 就执行 `pm2 restart`**：503 是 Redis 故障的显式提示，重启应用不能修复，反而会中断在途请求。

**nginx**

- 只反代应用端口（如 3000），**绝不对外放行 6379**。
- 单实例后端不要配置多 upstream 重试；`proxy_next_upstream off;` 更符合语义。
- 建议 `proxy_read_timeout 60s;`，并保留 502/503 的友好错误页。
- 如需外部健康检查，用 `/api/setup/status`（公开接口，不依赖 Redis）判断应用存活；Redis 存活另用 `redis-cli ping` 单独探测。

---

## 7. 监控与告警

### 7.1 采集命令

```bash
P='<密码>'
redis-cli -a "$P" --no-auth-warning INFO persistence | egrep 'aof_enabled|aof_last_write_status|rdb_last_bgsave_status'
redis-cli -a "$P" --no-auth-warning INFO memory      | egrep 'used_memory_human|maxmemory_human|maxmemory_policy'
redis-cli -a "$P" --no-auth-warning INFO stats       | egrep 'evicted_keys|rejected_connections'
redis-cli -a "$P" --no-auth-warning INFO clients     | egrep 'connected_clients'
```

### 7.2 告警规则（建议）

| 指标 | 阈值 | 含义 |
|---|---|---|
| `evicted_keys` | **> 0 立即告警** | 会话可能被淘汰，检查 `maxmemory-policy` 与内存 |
| `maxmemory_policy` | 必须为 `noeviction` | 配置漂移检测 |
| `used_memory / maxmemory` | > 80% | 内存接近上限（`noeviction` 下会开始拒绝写入） |
| `aof_enabled` | 必须为 `1` | 防止持久化被误关 |
| `aof_last_write_status` | 必须为 `ok` | AOF 写盘异常 |
| `redis-cli ping` | 每分钟 | 进程存活 |
| 备份文件数量 | ≥ 7 份且最新一份 < 26 小时 | 备份任务失效 |

> 可用云监控的"自定义探测"或一条 cron + 邮件/钉钉 webhook 实现，不必引入 Prometheus。

---

## 8. 故障处置 Runbook

| 现象 | 判断 | 处置 |
|---|---|---|
| 全站 API 返回 503「认证服务暂不可用」 | Redis 不通 | `redis-cli ping` → `systemctl status redis-server` → 看 `logfile` → 重启 |
| 打开页面就 500 | 例外情况，检查应用日志；正常情况下 setup 闸门已回退查库 | `pm2 logs` 看堆栈 |
| 用户频繁被踢下线 | 大概率 `evicted_keys > 0` | 改回 `noeviction`，清理 `cache:*` 键，检查内存上限 |
| 写入报 `OOM command not allowed` | `noeviction` 且内存满 | 扩容 `maxmemory`，或清理 `cache:*` / `captcha:*` |
| Redis 重启后全员掉线 | 没开 AOF 或 AOF 丢失 | 确认 `appendonly yes`，按 4.2 恢复备份 |
| 磁盘满导致 AOF 写入失败 | `aof_last_write_status:err` | 清理日志/备份，扩容磁盘，`CONFIG SET appendonly no` 后修复再开 |

**恢复顺序**：先 Redis，后应用。不要先重启应用。

---

## 9. 验收清单

- [ ] `appendonly yes`，`aof_last_write_status` = `ok`
- [ ] `maxmemory-policy` = `noeviction`
- [ ] `bind 127.0.0.1`（或内网 IP）+ 安全组未放行 6379
- [ ] `requirepass` 已设置，且与 `NUXT_REDIS_URL` 一致
- [ ] 每日 02:05 备份任务落盘成功，7 天轮转正常
- [ ] **完成一次恢复演练**（停服 → 恢复 → 验证登录与库存页）
- [ ] 三项告警已配置：`evicted_keys=0`、`aof_enabled=1`、内存 < 80%
- [ ] **假故障演练**：`systemctl stop redis-server` 后
      - 页面仍可打开（显示登录页/主界面）
      - 业务 API 返回 503 而非 500
      - pm2 未出现重启循环（`pm2 status` 查看 restart 次数不变）
- [ ] 演练后 `systemctl start redis-server`，确认无需重启应用即可恢复

---

## 10. 已知边界（本期不处理）

1. **单实例无自动切换**：机器级故障需人工按 4.2 恢复。
2. **`/api/setup/init` 仍依赖 Redis**：仅首次初始化使用，若该时点 Redis 不可用会失败并需重试。
3. **会话与缓存共用实例**：已用 `noeviction` + 缓存 TTL 规避，但若将来数据量增大，建议把 `cache` 拆到独立实例。
4. **未做连接层重试/熔断**：当前依赖"快速失败 + 明确 503"；如需进一步降低抖动影响，可在 `nuxt.config.ts` 的 storage 上增加超时参数。
5. **不做多租户/多实例**：会话共享在单实例 Redis 上成立；若将来横向扩容应用节点，本方案仍然适用（会话在 Redis 中集中），但需重新评估 Redis 容量。
