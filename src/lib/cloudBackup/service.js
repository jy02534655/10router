// 云端备份服务：配置读写（密钥脱敏/留空保留）+ 立即备份 + 从云端恢复。
// 快照内容 = exportDb() 的整库配置 JSON（与 profile「下载备份」同源）；恢复走 importDb()。
import { exportDb, importDb, getSettings } from "@/lib/db/index.js";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { BACKUP_KEY } from "./constants.js";
import {
  getProvider, listProviders, PROVIDER_REQUIRED_FIELDS, ALL_SECRET_FIELDS,
} from "./providers.js";
import { readState, saveState, appendLog } from "./store.js";

function httpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function parseJsonObject(text) {
  if (text && typeof text === "object") return text;
  try {
    const v = JSON.parse(text || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

// 回显脱敏：任何 provider 的密钥字段只要已保存就显示 ***（切换 provider 也不泄露旧密钥）。
export function maskConfig(config) {
  const out = { ...(config || {}) };
  for (const field of ALL_SECRET_FIELDS) {
    if (out[field]) out[field] = "***";
  }
  return out;
}

// 保存时合并配置：密钥字段留空或为 *** 表示保留旧值；其余字段按传入值覆盖。
export function mergeConfig(oldConfig, incoming) {
  const next = { ...(oldConfig && typeof oldConfig === "object" ? oldConfig : {}) };
  for (const [key, value] of Object.entries(incoming || {})) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (ALL_SECRET_FIELDS.includes(key) && (trimmed === "" || trimmed === "***")) continue;
    next[key] = trimmed;
  }
  return next;
}

export function normalizeInterval(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 4320) {
    throw httpError("interval_min 须为 1-4320 的整数（分钟）");
  }
  return n;
}

export async function getStateView() {
  const st = await readState();
  const config = parseJsonObject(st.config);
  return {
    provider: st.provider || "",
    config: maskConfig(config),
    last_backup_at: st.last_backup_at || null,
    last_status: st.last_status || "",
    last_error: st.last_error || "",
    interval_min: st.interval_min ?? null,
    updated_at: st.updated_at || null,
    running: Boolean(globalThis.__cloudBackupRunning),
  };
}

export async function saveCloudBackupConfig(body = {}) {
  const providerName = String(body.provider || "").trim();
  const provider = getProvider(providerName);
  if (!provider) throw httpError(`未知 provider（可用：${listProviders().join(" / ")}）`);
  const st = await readState();
  const config = mergeConfig(parseJsonObject(st.config), body.config);
  provider.validate(config);
  const hasInterval = Object.prototype.hasOwnProperty.call(body, "intervalMin")
    || Object.prototype.hasOwnProperty.call(body, "interval_min");
  const intervalMin = hasInterval
    ? normalizeInterval(body.intervalMin ?? body.interval_min)
    : (st.interval_min ?? null);
  await saveState({ provider: providerName, config: JSON.stringify(config), interval_min: intervalMin });
  return await getStateView();
}

async function resolveConfiguredProvider() {
  const st = await readState();
  const provider = getProvider(st.provider);
  if (!provider) throw httpError("尚未配置云端备份 provider，请先保存配置", 400);
  const config = parseJsonObject(st.config);
  provider.validate(config);
  return { st, provider, providerName: st.provider, config };
}

function beginRun() {
  if (globalThis.__cloudBackupRunning) throw httpError("云端备份/恢复正在进行中，请稍候", 409);
  globalThis.__cloudBackupRunning = true;
}

export function isCloudBackupRunning() {
  return Boolean(globalThis.__cloudBackupRunning);
}

// 立即备份：exportDb → 分片上传 → 写状态/日志。
export async function runCloudBackup() {
  beginRun();
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let providerName = "";
  try {
    const { st, provider, config } = await resolveConfiguredProvider();
    providerName = st.provider || "";
    const payload = await exportDb();
    const res = await provider.push(BACKUP_KEY, payload, config);
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - t0;
    await saveState({ last_backup_at: finishedAt, last_status: "ok", last_error: "" });
    await appendLog({
      provider: providerName, action: "backup", status: "ok",
      sizeBytes: res.size_bytes, chunks: res.chunks, durationMs, startedAt, finishedAt,
    });
    return {
      size_bytes: res.size_bytes,
      chunks: res.chunks,
      duration_ms: durationMs,
      credential_errors: Array.isArray(payload?.credentialErrors) ? payload.credentialErrors.length : 0,
    };
  } catch (err) {
    const message = String(err?.message || err).slice(0, 500);
    const finishedAt = new Date().toISOString();
    try {
      await saveState({ last_status: "error", last_error: message });
      await appendLog({
        provider: providerName, action: "backup", status: "error",
        error: message, durationMs: Date.now() - t0, startedAt, finishedAt,
      });
    } catch { /* 状态/日志写失败不覆盖原始错误 */ }
    throw err;
  } finally {
    globalThis.__cloudBackupRunning = false;
  }
}

// 从云端恢复：拉取最新快照 → 整库覆盖导入 → 重新应用出站代理（与导入备份路由一致）。
export async function restoreCloudBackup() {
  beginRun();
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  let providerName = "";
  try {
    const { st, provider, config } = await resolveConfiguredProvider();
    providerName = st.provider || "";
    const pulled = await provider.pull(BACKUP_KEY, config);
    if (!pulled || !pulled.payload) throw httpError("云端还没有备份快照，请先执行一次备份", 400);
    const payload = pulled.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw httpError("云端备份内容格式不正确，无法恢复", 400);
    }
    if (!payload.settings && !payload.providerConnections && !payload.apiKeys && !payload.combos) {
      throw httpError("云端备份内容缺少可识别的配置字段，无法恢复", 400);
    }
    await importDb(payload);
    try {
      const settings = await getSettings();
      applyOutboundProxyEnv(settings);
    } catch (err) {
      console.warn("[cloud-backup] 恢复后重新应用出站代理失败:", err?.message || err);
    }
    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - t0;
    await saveState({ last_status: "ok", last_error: "" });
    await appendLog({
      provider: providerName, action: "restore", status: "ok",
      sizeBytes: pulled.meta?.size_bytes ?? null, chunks: pulled.meta?.chunks ?? null,
      durationMs, startedAt, finishedAt,
    });
    return {
      size_bytes: pulled.meta?.size_bytes ?? null,
      chunks: pulled.meta?.chunks ?? null,
      created_at: pulled.meta?.created_at || null,
      duration_ms: durationMs,
    };
  } catch (err) {
    const message = String(err?.message || err).slice(0, 500);
    const finishedAt = new Date().toISOString();
    try {
      await saveState({ last_status: "error", last_error: message });
      await appendLog({
        provider: providerName, action: "restore", status: "error",
        error: message, durationMs: Date.now() - t0, startedAt, finishedAt,
      });
    } catch { /* 状态/日志写失败不覆盖原始错误 */ }
    throw err;
  } finally {
    globalThis.__cloudBackupRunning = false;
  }
}

export { PROVIDER_REQUIRED_FIELDS };
