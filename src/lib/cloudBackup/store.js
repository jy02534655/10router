// 云端备份状态与日志持久化：cloudBackupState（固定 id=1 单行）+ cloudBackupLog（追加写）。
import { getAdapter } from "@/lib/db/driver.js";

const STATE_ID = 1;

function emptyState() {
  return {
    id: STATE_ID,
    provider: "",
    config: "{}",
    last_backup_at: null,
    last_status: "",
    last_error: "",
    interval_min: null,
    updated_at: null,
  };
}

export async function readState() {
  const db = await getAdapter();
  const row = db.get("SELECT * FROM cloudBackupState WHERE id = ?", [STATE_ID]);
  return row ? { ...emptyState(), ...row } : emptyState();
}

// 写入单行状态：patch 里的字段覆盖旧值；updated_at 每次刷新（定时判定以此为上次尝试时间）。
export async function saveState(patch = {}) {
  const db = await getAdapter();
  const cur = await readState();
  const next = { ...cur, ...patch, id: STATE_ID, updated_at: new Date().toISOString() };
  db.run(
    `INSERT INTO cloudBackupState (id, provider, config, last_backup_at, last_status, last_error, interval_min, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       provider=excluded.provider, config=excluded.config,
       last_backup_at=excluded.last_backup_at, last_status=excluded.last_status,
       last_error=excluded.last_error, interval_min=excluded.interval_min, updated_at=excluded.updated_at`,
    [
      STATE_ID,
      next.provider || "",
      typeof next.config === "string" ? next.config : JSON.stringify(next.config || {}),
      next.last_backup_at ?? null,
      next.last_status || "",
      next.last_error || "",
      next.interval_min ?? null,
      next.updated_at,
    ],
  );
  return next;
}

export async function appendLog(entry = {}) {
  const db = await getAdapter();
  const startedAt = entry.startedAt || new Date().toISOString();
  const finishedAt = entry.finishedAt || new Date().toISOString();
  const durationMs = entry.durationMs ?? Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt) || 0);
  db.run(
    `INSERT INTO cloudBackupLog (provider, action, status, size_bytes, chunks, duration_ms, error, started_at, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      entry.provider || "",
      entry.action || "backup",
      entry.status || "ok",
      entry.sizeBytes ?? null,
      entry.chunks ?? null,
      durationMs,
      entry.error || "",
      startedAt,
      finishedAt,
    ],
  );
}

export async function listLogs({ limit = 20 } = {}) {
  const db = await getAdapter();
  const safeLimit = Math.min(100, Math.max(1, Number(limit) || 20));
  return db.all(
    `SELECT id, provider, action, status, size_bytes, chunks, duration_ms, error, started_at, finished_at
     FROM cloudBackupLog ORDER BY started_at DESC, id DESC LIMIT ?`,
    [safeLimit],
  );
}

export async function clearLogs() {
  const db = await getAdapter();
  const res = db.run("DELETE FROM cloudBackupLog");
  return res?.changes ?? 0;
}
