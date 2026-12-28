"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Card, ConfirmModal, Input, SegmentedControl } from "@/shared/components";
import { onLocaleChange, translate } from "@/i18n/runtime";
import { SUPABASE_TABLE_SQL } from "@/lib/cloudBackup/constants.js";

// 云端备份：把整库配置快照（与「下载备份」同源）分片上传到自建云端。
// 独立于设置页的模块：provider 配置 / 立即备份 / 从云端恢复 / 备份记录 / 定时。
const PROVIDER_OPTIONS = [
  { value: "turso", label: "Turso", icon: "database" },
  { value: "cloudflare", label: "Cloudflare D1", icon: "cloud" },
  { value: "supabase", label: "Supabase", icon: "bolt" },
];

const PROVIDER_FIELDS = {
  turso: [
    { key: "tursoUrl", label: "Database URL", placeholder: "libsql://your-db.turso.io" },
    { key: "token", label: "Auth Token", placeholder: "eyJ...", secret: true },
  ],
  cloudflare: [
    { key: "accountId", label: "Account ID", placeholder: "Cloudflare Account ID" },
    { key: "databaseId", label: "Database ID", placeholder: "D1 Database ID" },
    { key: "apiToken", label: "API Token", placeholder: "D1 编辑权限的 API Token", secret: true },
  ],
  supabase: [
    { key: "supabaseUrl", label: "Project URL", placeholder: "https://xxxxx.supabase.co" },
    { key: "apiKey", label: "API Key (service_role)", placeholder: "sb_secret_... / service_role key", secret: true },
  ],
};

const PROVIDER_HELP = {
  turso: "Uses Turso's SQL over HTTP API; the sync_blob table is created automatically.",
  cloudflare: "Reads and writes through the Cloudflare D1 REST API; the sync_blob table is created automatically (apiToken needs D1 edit permission).",
  supabase: "Create the table in Supabase SQL Editor first. Backups contain plaintext credentials — use the service_role / secret key and never expose sync_blob to anon.",
};

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "-";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(iso) {
  if (!iso) return "-";
  try {
    return new Date(iso).toLocaleString("zh-CN", { hour12: false });
  } catch {
    return iso;
  }
}

function buildFormFromState(data) {
  const provider = data?.provider || "turso";
  const config = data?.config || {};
  const next = {};
  for (const field of PROVIDER_FIELDS[provider] || []) {
    // 密钥回显为 ***，输入框留空表示不修改已保存密钥。
    next[field.key] = field.secret && config[field.key] === "***" ? "" : (config[field.key] || "");
  }
  return {
    provider,
    config: next,
    intervalMin: data?.interval_min ?? "",
  };
}

export default function CloudBackupClient() {
  const [stateData, setStateData] = useState(null);
  const [form, setForm] = useState({ provider: "turso", config: {}, intervalMin: "" });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [status, setStatus] = useState({ type: "", message: "" });
  const [logs, setLogs] = useState([]);
  const [logsLoading, setLogsLoading] = useState(false);
  const [, setLocaleTick] = useState(0);

  useEffect(() => onLocaleChange(() => setLocaleTick((v) => v + 1)), []);

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    try {
      const res = await fetch("/api/cloud-backup/log?limit=20");
      const data = await res.json().catch(() => ({}));
      if (res.ok) setLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch { /* 记录加载失败不影响主流程 */ } finally {
      setLogsLoading(false);
    }
  }, []);

  const loadState = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/cloud-backup");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load cloud backup state");
      setStateData(data);
      setForm(buildFormFromState(data));
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to load cloud backup state" });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadState();
    loadLogs();
  }, [loadState, loadLogs]);

  const activeProvider = form.provider || "turso";
  const fields = PROVIDER_FIELDS[activeProvider] || [];
  const savedConfig = stateData?.config || {};

  const setField = (key, value) => {
    setForm((prev) => ({ ...prev, config: { ...prev.config, [key]: value } }));
  };

  const switchProvider = (value) => {
    setForm((prev) => {
      const next = {};
      for (const field of PROVIDER_FIELDS[value] || []) {
        next[field.key] = prev.provider === value
          ? (prev.config[field.key] || "")
          : (field.secret && savedConfig[field.key] === "***" ? "" : (savedConfig[field.key] || ""));
      }
      return { ...prev, provider: value, config: next };
    });
    setStatus({ type: "", message: "" });
  };

  const handleSave = async () => {
    setSaving(true);
    setStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/cloud-backup", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: form.provider,
          config: form.config,
          intervalMin: form.intervalMin === "" ? null : Number(form.intervalMin),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to save cloud backup config");
      setStateData(data);
      setForm(buildFormFromState(data));
      setStatus({ type: "success", message: translate("Cloud backup settings saved") });
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to save cloud backup config" });
    } finally {
      setSaving(false);
    }
  };

  const handleRun = async () => {
    setRunning(true);
    setStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/cloud-backup/run", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to run cloud backup");
      const summary = `${translate("Cloud backup completed")} · ${formatBytes(data.size_bytes)} · ${data.chunks} ${translate("chunk(s)")} · ${data.duration_ms} ms`;
      if (data.credential_errors > 0) {
        setStatus({
          type: "error",
          message: `${summary} — ${translate("Some connections could not be decrypted; their credentials were uploaded as ciphertext.")} (${data.credential_errors})`,
        });
      } else {
        setStatus({ type: "success", message: summary });
      }
      await loadState();
      await loadLogs();
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to run cloud backup" });
      await loadLogs();
    } finally {
      setRunning(false);
    }
  };

  const handleRestore = async () => {
    setRestoring(true);
    setStatus({ type: "", message: "" });
    try {
      const res = await fetch("/api/cloud-backup/restore", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to restore cloud backup");
      setStatus({
        type: "success",
        message: `${translate("Restored from cloud backup")} · ${formatBytes(data.size_bytes)} · ${formatTime(data.created_at)}`,
      });
      setConfirmOpen(false);
      await loadState();
      await loadLogs();
    } catch (err) {
      setStatus({ type: "error", message: err.message || "Failed to restore cloud backup" });
      setConfirmOpen(false);
      await loadLogs();
    } finally {
      setRestoring(false);
    }
  };

  const handleClearLogs = async () => {
    try {
      const res = await fetch("/api/cloud-backup/log", { method: "DELETE" });
      if (res.ok) setLogs([]);
    } catch { /* ignore */ }
  };

  const copySql = async () => {
    try {
      await navigator.clipboard.writeText(SUPABASE_TABLE_SQL);
      setStatus({ type: "success", message: translate("Table SQL copied") });
    } catch {
      setStatus({ type: "error", message: translate("Copy failed — select and copy the SQL manually") });
    }
  };

  const lastStatus = stateData?.last_status || "";
  const busy = running || restoring || stateData?.running;

  return (
    <div className="max-w-2xl mx-auto px-4 sm:px-0">
      <div className="flex flex-col gap-6">
        <Card>
          <div className="flex items-center gap-3 sm:gap-4 mb-4">
            <div className="size-10 sm:size-12 rounded-lg bg-sky-500/10 text-sky-500 flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-xl sm:text-2xl">cloud_upload</span>
            </div>
            <div>
              <h2 className="text-lg sm:text-xl font-semibold">{translate("Cloud Backup")}</h2>
              <p className="text-sm text-text-muted">
                {translate("Back up your database configuration to your own cloud storage")}
              </p>
            </div>
          </div>

          <div className="flex flex-col gap-3 pt-4 border-t border-border">
            <div>
              <p className="text-sm font-medium mb-2">{translate("Access mode")}</p>
              <SegmentedControl
                options={PROVIDER_OPTIONS.map((p) => ({ value: p.value, label: p.label, icon: p.icon }))}
                value={activeProvider}
                onChange={switchProvider}
              />
            </div>

            {fields.map((field) => {
              const secretSaved = field.secret && savedConfig[field.key] === "***";
              return (
                <Input
                  key={field.key}
                  label={field.label}
                  type={field.secret ? "password" : "text"}
                  value={form.config[field.key] || ""}
                  onChange={(e) => setField(field.key, e.target.value)}
                  placeholder={secretSaved ? translate("Saved — leave blank to keep") : field.placeholder}
                  autoComplete="off"
                />
              );
            })}

            <p className="text-xs text-text-muted">{translate(PROVIDER_HELP[activeProvider] || "")}</p>

            {activeProvider === "supabase" && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-text-muted">{translate("Table SQL (run in Supabase SQL Editor)")}</span>
                  <Button variant="ghost" size="xs" icon="content_copy" onClick={copySql}>
                    {translate("Copy SQL")}
                  </Button>
                </div>
                <pre className="text-xs p-3 rounded-lg bg-bg border border-border overflow-x-auto whitespace-pre">{SUPABASE_TABLE_SQL}</pre>
              </div>
            )}

            <Input
              label={translate("Auto backup interval (minutes)")}
              type="number"
              min={1}
              max={4320}
              value={form.intervalMin}
              onChange={(e) => setForm((prev) => ({ ...prev, intervalMin: e.target.value }))}
              placeholder={translate("Blank = disabled (1-4320)")}
              hint={translate("Runs in the background while 10Router is running")}
            />

            <div className="flex flex-col sm:flex-row gap-2 pt-1">
              <Button variant="secondary" icon="save" onClick={handleSave} loading={saving} disabled={busy}>
                {translate("Save settings")}
              </Button>
              <Button variant="success" icon="cloud_upload" onClick={handleRun} loading={running} disabled={saving || restoring || !stateData?.provider}>
                {translate("Back up now")}
              </Button>
              <Button variant="warning" icon="cloud_download" onClick={() => setConfirmOpen(true)} loading={restoring} disabled={saving || running || !stateData?.provider}>
                {translate("Restore from cloud")}
              </Button>
            </div>

            <p className="text-xs text-amber-600 dark:text-amber-400">
              {translate("The cloud snapshot contains provider credentials in readable form — keep your cloud storage private.")}
            </p>

            {status.message && (
              <p className={`text-sm ${status.type === "error" ? "text-red-500" : "text-green-600 dark:text-green-400"}`}>
                {status.message}
              </p>
            )}
          </div>
        </Card>

        <Card>
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-base sm:text-lg font-semibold">{translate("Backup status")}</h3>
            <Button variant="ghost" size="sm" icon="refresh" onClick={() => { loadState(); loadLogs(); }} loading={loading}>
              {translate("Refresh")}
            </Button>
          </div>
          <div className="flex flex-col gap-2 text-sm">
            <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-bg border border-border">
              <span className="text-text-muted">{translate("Configured provider")}</span>
              <span className="font-medium">{stateData?.provider || translate("Not configured")}</span>
            </div>
            <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-bg border border-border">
              <span className="text-text-muted">{translate("Last backup")}</span>
              <span className="font-medium">{stateData?.last_backup_at ? formatTime(stateData.last_backup_at) : translate("Never")}</span>
            </div>
            <div className="flex items-center justify-between gap-3 p-3 rounded-lg bg-bg border border-border">
              <span className="text-text-muted">{translate("Last result")}</span>
              <span className={`font-medium ${lastStatus === "ok" ? "text-green-600 dark:text-green-400" : lastStatus === "error" ? "text-red-500" : ""}`}>
                {lastStatus === "ok" ? translate("Success") : lastStatus === "error" ? translate("Failed") : "-"}
              </span>
            </div>
            {stateData?.last_error && (
              <p className="text-xs text-red-500 break-all p-3 rounded-lg bg-red-500/5 border border-red-500/20">
                {stateData.last_error}
              </p>
            )}
          </div>
        </Card>

        <Card>
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-base sm:text-lg font-semibold">{translate("Backup history")}</h3>
            {logs.length > 0 && (
              <Button variant="ghost" size="sm" icon="delete" onClick={handleClearLogs}>
                {translate("Clear history")}
              </Button>
            )}
          </div>
          {logsLoading && logs.length === 0 ? (
            <p className="text-sm text-text-muted">{translate("Loading…")}</p>
          ) : logs.length === 0 ? (
            <p className="text-sm text-text-muted">{translate("No backup records yet")}</p>
          ) : (
            <div className="flex flex-col gap-2">
              {logs.map((log) => (
                <div key={log.id} className="flex flex-col gap-1 p-3 rounded-lg bg-bg border border-border text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-sm">
                      {log.action === "restore" ? translate("Restore") : translate("Backup")}
                      <span className="ml-2 text-text-muted font-normal">{log.provider}</span>
                    </span>
                    <span className={log.status === "ok" ? "text-green-600 dark:text-green-400" : "text-red-500"}>
                      {log.status === "ok" ? translate("Success") : translate("Failed")}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-x-3 gap-y-1 text-text-muted">
                    <span>{formatTime(log.started_at)}</span>
                    {log.size_bytes != null && <span>{formatBytes(log.size_bytes)}</span>}
                    {log.chunks != null && <span>{log.chunks} {translate("chunk(s)")}</span>}
                    {log.duration_ms != null && <span>{log.duration_ms} ms</span>}
                  </div>
                  {log.error && <p className="text-red-500 break-all">{log.error}</p>}
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      <ConfirmModal
        isOpen={confirmOpen}
        onClose={() => { if (!restoring) setConfirmOpen(false); }}
        onConfirm={handleRestore}
        title={translate("Restore from cloud")}
        message={translate("Local configuration will be overwritten by the cloud snapshot (the cloud backup connection itself is kept). Continue?")}
        confirmText={translate("Restore")}
        cancelText={translate("Cancel")}
        variant="danger"
        loading={restoring}
      />
    </div>
  );
}
