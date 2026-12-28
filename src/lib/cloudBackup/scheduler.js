// 定时自动备份：服务进程内每 60s 轮询一次，按 interval_min 判定是否到期。
// 上次尝试时间用 cloudBackupState.updated_at（每次备份成功/失败都会刷新），
// 失败后同样等满一个间隔再重试，不会每个 tick 反复打云端。
import { readState } from "./store.js";
import { runCloudBackup, isCloudBackupRunning } from "./service.js";

export function shouldRunScheduled(state, nowMs = Date.now()) {
  const interval = Number(state?.interval_min);
  if (!state?.provider || !Number.isFinite(interval) || interval <= 0) return false;
  if (isCloudBackupRunning()) return false;
  const lastAttempt = Date.parse(state?.updated_at || state?.last_backup_at || "") || 0;
  if (lastAttempt && nowMs - lastAttempt < interval * 60 * 1000) return false;
  return true;
}

export async function runScheduledBackups(nowMs = Date.now()) {
  try {
    const st = await readState();
    if (!shouldRunScheduled(st, nowMs)) return 0;
    await runCloudBackup();
    return 1;
  } catch (err) {
    console.warn("[cloud-backup] 定时备份失败:", err?.message || err);
    return 0;
  }
}

export function startCloudBackupScheduler({ intervalMs = 60 * 1000 } = {}) {
  if (!intervalMs || intervalMs <= 0) return null;
  if (globalThis.__cloudBackupSchedulerStarted) return null;
  globalThis.__cloudBackupSchedulerStarted = true;
  let running = false; // 上一轮还没跑完时不叠加新轮次
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runScheduledBackups();
    } catch (err) {
      console.error("[cloud-backup] 定时轮询失败:", err?.message || err);
    } finally {
      running = false;
    }
  }, intervalMs);
  if (timer.unref) timer.unref();
  return timer;
}
