// 云端备份模块单测：分片快照 / 三 provider 协议 / 配置脱敏 / 备份恢复 / 定时判定 / 路由校验。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";

// 路由鉴权 mock：只验证路由层参数校验与 401，不依赖 next/headers 请求上下文。
const authMock = vi.hoisted(() => ({ value: false }));
vi.mock("@/lib/cloudBackup/routeAuth", () => ({
  isCloudBackupAuthorized: vi.fn(async () => authMock.value),
}));

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "10router-cloudbackup-"));
const originalDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = tempDir;

const dbApi = await import("@/lib/db/index.js");
const { pushSnapshotBlob, pullSnapshotBlob, splitTextByBytes } = await import("@/lib/cloudBackup/snapshot.js");
const { getProvider, listProviders } = await import("@/lib/cloudBackup/providers.js");
const service = await import("@/lib/cloudBackup/service.js");
const store = await import("@/lib/cloudBackup/store.js");
const scheduler = await import("@/lib/cloudBackup/scheduler.js");
const { BACKUP_KEY } = await import("@/lib/cloudBackup/constants.js");
const { GET: getState, PUT: putConfig } = await import("@/app/api/cloud-backup/route.js");
const { POST: runBackupRoute } = await import("@/app/api/cloud-backup/run/route.js");
const { POST: restoreRoute } = await import("@/app/api/cloud-backup/restore/route.js");
const { GET: getLogRoute } = await import("@/app/api/cloud-backup/log/route.js");

const originalFetch = globalThis.fetch;

beforeAll(async () => {
  await dbApi.initDb();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.__cloudBackupRunning = false;
  authMock.value = false;
  vi.restoreAllMocks();
});

afterAll(() => {
  if (originalDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = originalDataDir;
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* open sqlite handle on Windows */ }
});

function memoryAdapter() {
  const map = new Map();
  return {
    map,
    async put(key, payload) { map.set(key, payload); },
    async get(key) { return map.has(key) ? map.get(key) : null; },
    async list(prefix) { return [...map.keys()].filter((k) => k.startsWith(prefix)); },
    async del(keys) { for (const k of keys) map.delete(k); },
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

// 模拟 Turso SQL over HTTP /v2/pipeline（内存表 + 协议断言）。
function makeTursoFetch(storeMap) {
  return async (url, init = {}) => {
    if (!String(url).endsWith("/v2/pipeline")) throw new Error(`unexpected turso url: ${url}`);
    if (init.headers?.Authorization !== "Bearer turso-token") {
      return jsonResponse({ results: [{ type: "error", error: { message: "401 unauthorized" } }] }, 401);
    }
    const body = JSON.parse(init.body);
    const stmt = body.requests?.[0]?.stmt || {};
    const sql = stmt.sql || "";
    const args = (stmt.args || []).map((a) => (a.type === "null" ? null : a.value));
    let rows = [];
    if (/^CREATE TABLE/i.test(sql)) rows = [];
    else if (/^INSERT INTO sync_blob/i.test(sql)) storeMap.set(args[0], args[1]);
    else if (/^SELECT payload FROM sync_blob/i.test(sql)) {
      if (storeMap.has(args[0])) rows = [[{ type: "text", value: storeMap.get(args[0]) }]];
    } else if (/^SELECT project_id FROM sync_blob WHERE project_id LIKE/i.test(sql)) {
      const prefix = String(args[0]).replace(/%$/, "");
      rows = [...storeMap.keys()].filter((k) => k.startsWith(prefix)).map((k) => [{ type: "text", value: k }]);
    } else if (/^DELETE FROM sync_blob/i.test(sql)) storeMap.delete(args[0]);
    const cols = /SELECT payload/i.test(sql)
      ? [{ name: "payload" }]
      : /SELECT project_id/i.test(sql) ? [{ name: "project_id" }] : [];
    return jsonResponse({
      results: [
        { type: "ok", response: { type: "execute", result: { cols, rows } } },
        { type: "ok", response: { type: "close" } },
      ],
    });
  };
}

// 模拟 Cloudflare D1 REST API。
function makeD1Fetch(storeMap) {
  return async (url, init = {}) => {
    if (!String(url).includes("/accounts/acc-1/d1/database/db-1/query")) {
      throw new Error(`unexpected d1 url: ${url}`);
    }
    if (init.headers?.Authorization !== "Bearer cf-token") {
      return jsonResponse({ success: false, errors: [{ message: "Authentication error" }] }, 403);
    }
    const { sql, params = [] } = JSON.parse(init.body);
    let results = [];
    if (/^INSERT INTO sync_blob/i.test(sql)) storeMap.set(params[0], params[1]);
    else if (/^SELECT payload FROM sync_blob/i.test(sql)) {
      if (storeMap.has(params[0])) results = [{ payload: storeMap.get(params[0]) }];
    } else if (/^SELECT project_id FROM sync_blob WHERE project_id LIKE/i.test(sql)) {
      const prefix = String(params[0]).replace(/%$/, "");
      results = [...storeMap.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ project_id: k }));
    } else if (/^DELETE FROM sync_blob/i.test(sql)) storeMap.delete(params[0]);
    return jsonResponse({ success: true, result: [{ results }] });
  };
}

// 模拟 Supabase PostgREST /rest/v1/sync_blob。
function makeSupabaseFetch(storeMap) {
  return async (url, init = {}) => {
    const u = String(url);
    if (!u.startsWith("https://demo.supabase.co/rest/v1/sync_blob")) throw new Error(`unexpected supabase url: ${u}`);
    if (init.headers?.apikey !== "sb-secret" || init.headers?.Authorization !== "Bearer sb-secret") {
      return jsonResponse({ message: "Invalid API key" }, 401);
    }
    const method = init.method || "GET";
    if (method === "POST") {
      for (const row of JSON.parse(init.body)) storeMap.set(row.project_id, row.payload);
      return new Response(null, { status: 201 });
    }
    if (method === "DELETE") {
      const m = u.match(/project_id=in\.\((.*)\)$/);
      const keys = decodeURIComponent(m?.[1] || "").split(",").map((s) => s.replace(/^"|"$/g, "")).filter(Boolean);
      for (const k of keys) storeMap.delete(k);
      return new Response(null, { status: 204 });
    }
    const eqMatch = u.match(/project_id=eq\.([^&]+)/);
    if (eqMatch) {
      const key = decodeURIComponent(eqMatch[1]);
      return jsonResponse(storeMap.has(key) ? [{ payload: storeMap.get(key) }] : []);
    }
    const likeMatch = u.match(/project_id=like\.([^&]+)/);
    if (likeMatch) {
      const prefix = decodeURIComponent(likeMatch[1]).replace(/\*$/, "");
      return jsonResponse([...storeMap.keys()].filter((k) => k.startsWith(prefix)).map((k) => ({ project_id: k })));
    }
    return jsonResponse([]);
  };
}

describe("cloud backup snapshot", () => {
  it("splits by UTF-8 bytes without breaking surrogate pairs", () => {
    const text = `a😀中文${"b".repeat(50)}`;
    const chunks = splitTextByBytes(text, 5);
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(5);
    expect(chunks.some((c) => c.includes("😀"))).toBe(true);
  });

  it("push/pull round-trips a large payload and prunes stale chunks", async () => {
    const adapter = memoryAdapter();
    const payload = {
      settings: { siteName: "snap" },
      providerConnections: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, data: "中文内容".repeat(600) })),
    };
    const res = await pushSnapshotBlob(adapter, payload);
    expect(res.chunks).toBeGreaterThan(1);
    expect(adapter.map.size).toBe(res.chunks + 1); // 分片 + 清单
    const pulled = await pullSnapshotBlob(adapter);
    expect(pulled.payload).toEqual(payload);
    expect(pulled.meta.chunks).toBe(res.chunks);

    const firstKeys = [...adapter.map.keys()];
    const res2 = await pushSnapshotBlob(adapter, { settings: { siteName: "v2" } });
    expect(res2.chunks).toBe(1);
    const secondKeys = [...adapter.map.keys()];
    expect(secondKeys.length).toBe(2);
    // 旧 gen 分片全部被清理
    for (const k of firstKeys) if (k !== BACKUP_KEY) expect(secondKeys.includes(k)).toBe(false);
    expect((await pullSnapshotBlob(adapter)).payload).toEqual({ settings: { siteName: "v2" } });
  });

  it("returns null when no snapshot and throws on missing chunk", async () => {
    const adapter = memoryAdapter();
    expect(await pullSnapshotBlob(adapter)).toBeNull();
    const payload = { settings: { pad: "x".repeat(200000) } };
    const res = await pushSnapshotBlob(adapter, payload);
    expect(res.chunks).toBeGreaterThan(1);
    adapter.map.delete(`${BACKUP_KEY}::${res.gen}::c0`);
    await expect(pullSnapshotBlob(adapter)).rejects.toThrow(/分片缺失/);
  });
});

describe("cloud backup providers", () => {
  it("registers turso / cloudflare / supabase", () => {
    expect(listProviders().sort()).toEqual(["cloudflare", "supabase", "turso"]);
  });

  it("turso provider pushes and pulls through /v2/pipeline", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeTursoFetch(table));
    const provider = getProvider("turso");
    const config = { tursoUrl: "libsql://demo.turso.io", token: "turso-token" };
    const payload = { settings: { siteName: "t" }, providerConnections: [{ id: "a", data: "中文".repeat(30000) }] };
    const res = await provider.push(BACKUP_KEY, payload, config);
    expect(res.chunks).toBeGreaterThan(1);
    const pulled = await provider.pull(BACKUP_KEY, config);
    expect(pulled.payload).toEqual(payload);

    const calls = globalThis.fetch.mock.calls;
    expect(calls[0][0]).toBe("https://demo.turso.io/v2/pipeline");
    expect(calls[0][1].headers.Authorization).toBe("Bearer turso-token");
    const firstBody = JSON.parse(calls[0][1].body);
    expect(firstBody.requests[0].stmt.sql).toMatch(/^CREATE TABLE IF NOT EXISTS sync_blob/);
    expect(firstBody.requests[1].type).toBe("close");
  });

  it("turso provider maps 401 to a readable auth error", async () => {
    globalThis.fetch = vi.fn(makeTursoFetch(new Map()));
    const provider = getProvider("turso");
    await expect(provider.push(BACKUP_KEY, { a: 1 }, { tursoUrl: "libsql://demo.turso.io", token: "bad" }))
      .rejects.toThrow(/鉴权失败/);
  });

  it("cloudflare provider pushes and pulls through D1 REST API", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeD1Fetch(table));
    const provider = getProvider("cloudflare");
    const config = { accountId: "acc-1", databaseId: "db-1", apiToken: "cf-token" };
    const payload = { settings: { siteName: "cf" }, combos: [{ id: "x", models: ["a"] }] };
    const res = await provider.push(BACKUP_KEY, payload, config);
    expect(res.size_bytes).toBeGreaterThan(0);
    const pulled = await provider.pull(BACKUP_KEY, config);
    expect(pulled.payload).toEqual(payload);
    const calls = globalThis.fetch.mock.calls;
    expect(calls[0][0]).toContain("/accounts/acc-1/d1/database/db-1/query");
    expect(calls[0][1].headers.Authorization).toBe("Bearer cf-token");
  });

  it("supabase provider pushes and pulls through PostgREST", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeSupabaseFetch(table));
    const provider = getProvider("supabase");
    const config = { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" };
    const payload = { settings: { siteName: "sb" }, apiKeys: [{ id: "k", key: "sk-x" }] };
    await provider.push(BACKUP_KEY, payload, config);
    const pulled = await provider.pull(BACKUP_KEY, config);
    expect(pulled.payload).toEqual(payload);
    const calls = globalThis.fetch.mock.calls;
    expect(calls[0][0]).toContain("/rest/v1/sync_blob");
    expect(calls[0][1].headers.apikey).toBe("sb-secret");
  });

  it("supabase provider explains a missing sync_blob table", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ message: 'relation "sync_blob" does not exist' }, 404));
    const provider = getProvider("supabase");
    await expect(provider.push(BACKUP_KEY, { a: 1 }, { supabaseUrl: "https://demo.supabase.co", apiKey: "sb-secret" }))
      .rejects.toThrow(/未找到 sync_blob 表/);
  });

  it("validates required provider fields", () => {
    expect(() => getProvider("turso").validate({ tursoUrl: "", token: "" })).toThrow(/缺少配置/);
    expect(() => getProvider("cloudflare").validate({ accountId: "a" })).toThrow(/缺少配置/);
    expect(() => getProvider("supabase").validate({ supabaseUrl: "ftp://x", apiKey: "k" })).toThrow(/Project URL/);
    expect(() => getProvider("turso").validate({ tursoUrl: "libsql://x.turso.io", token: "t" })).not.toThrow();
  });
});

describe("cloud backup config", () => {
  it("saves config, masks secrets and keeps saved secret when blank", async () => {
    const saved = await service.saveCloudBackupConfig({
      provider: "turso",
      config: { tursoUrl: " libsql://demo.turso.io ", token: "super-secret" },
      intervalMin: 30,
    });
    expect(saved.provider).toBe("turso");
    expect(saved.config.tursoUrl).toBe("libsql://demo.turso.io");
    expect(saved.config.token).toBe("***");
    expect(saved.interval_min).toBe(30);
    expect(JSON.parse((await store.readState()).config).token).toBe("super-secret");

    const saved2 = await service.saveCloudBackupConfig({
      provider: "turso",
      config: { tursoUrl: "libsql://demo.turso.io", token: "" },
      intervalMin: null,
    });
    expect(JSON.parse((await store.readState()).config).token).toBe("super-secret");
    expect(saved2.interval_min).toBeNull();
  });

  it("rejects unknown provider, invalid interval and missing fields", async () => {
    await expect(service.saveCloudBackupConfig({ provider: "nope", config: {} })).rejects.toThrow(/未知 provider/);
    await expect(service.saveCloudBackupConfig({ provider: "turso", config: {}, intervalMin: 0 })).rejects.toThrow(/1-4320/);
    await expect(service.saveCloudBackupConfig({ provider: "cloudflare", config: {}, intervalMin: 10 })).rejects.toThrow(/缺少配置/);
  });
});

describe("cloud backup run & restore", () => {
  it("backs up, restores from cloud and logs both actions", async () => {
    const table = new Map();
    globalThis.fetch = vi.fn(makeTursoFetch(table));
    await service.saveCloudBackupConfig({
      provider: "turso",
      config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" },
      intervalMin: null,
    });

    await dbApi.updateSettings({ siteName: "snapshot-value" });
    const run = await service.runCloudBackup();
    expect(run.size_bytes).toBeGreaterThan(0);
    expect(run.chunks).toBeGreaterThanOrEqual(1);
    let st = await store.readState();
    expect(st.last_status).toBe("ok");
    expect(st.last_error).toBe("");
    expect(st.last_backup_at).toBeTruthy();
    let logs = await store.listLogs();
    expect(logs[0].action).toBe("backup");
    expect(logs[0].status).toBe("ok");
    expect(logs[0].provider).toBe("turso");

    await dbApi.updateSettings({ siteName: "changed-later" });
    expect((await dbApi.getSettings()).siteName).toBe("changed-later");

    const restored = await service.restoreCloudBackup();
    expect(restored.size_bytes).toBeGreaterThan(0);
    expect((await dbApi.getSettings()).siteName).toBe("snapshot-value");
    st = await store.readState();
    expect(st.provider).toBe("turso"); // 云端备份连接本身保留
    logs = await store.listLogs();
    expect(logs[0].action).toBe("restore");
    expect(logs[0].status).toBe("ok");
  });

  it("records failure state and error log when cloud rejects", async () => {
    globalThis.fetch = vi.fn(async () => jsonResponse({ results: [{ type: "error", error: { message: "boom" } }] }, 500));
    await expect(service.runCloudBackup()).rejects.toThrow();
    const st = await store.readState();
    expect(st.last_status).toBe("error");
    expect(st.last_error).toBeTruthy();
    const logs = await store.listLogs();
    expect(logs[0].action).toBe("backup");
    expect(logs[0].status).toBe("error");
    expect(logs[0].error).toBeTruthy();
  });

  it("restore fails with a readable message when cloud has no snapshot", async () => {
    globalThis.fetch = vi.fn(makeTursoFetch(new Map()));
    await service.saveCloudBackupConfig({
      provider: "turso",
      config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" },
      intervalMin: null,
    });
    await expect(service.restoreCloudBackup()).rejects.toThrow(/云端还没有备份快照/);
  });
});

describe("cloud backup scheduler", () => {
  it("shouldRunScheduled respects provider, interval and running flag", () => {
    const now = Date.parse("2026-12-28T04:00:00Z");
    const ago = (min) => new Date(now - min * 60 * 1000).toISOString();
    expect(scheduler.shouldRunScheduled({ provider: "", interval_min: 30, updated_at: ago(60) }, now)).toBe(false);
    expect(scheduler.shouldRunScheduled({ provider: "turso", interval_min: null, updated_at: ago(60) }, now)).toBe(false);
    expect(scheduler.shouldRunScheduled({ provider: "turso", interval_min: 30, updated_at: ago(10) }, now)).toBe(false);
    expect(scheduler.shouldRunScheduled({ provider: "turso", interval_min: 30, updated_at: ago(31) }, now)).toBe(true);
    globalThis.__cloudBackupRunning = true;
    expect(scheduler.shouldRunScheduled({ provider: "turso", interval_min: 30, updated_at: ago(31) }, now)).toBe(false);
  });
});

describe("cloud backup routes", () => {
  it("returns 401 when unauthorized", async () => {
    authMock.value = false;
    const res = await getState(new Request("http://localhost/api/cloud-backup"));
    expect(res.status).toBe(401);
    const runRes = await runBackupRoute(new Request("http://localhost/api/cloud-backup/run", { method: "POST" }));
    expect(runRes.status).toBe(401);
  });

  it("validates config payload on PUT", async () => {
    authMock.value = true;
    const badProvider = await putConfig(new Request("http://localhost/api/cloud-backup", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "nope", config: {} }),
    }));
    expect(badProvider.status).toBe(400);
    expect((await badProvider.json()).error).toMatch(/未知 provider/);

    const badInterval = await putConfig(new Request("http://localhost/api/cloud-backup", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "turso",
        config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" },
        intervalMin: 99999,
      }),
    }));
    expect(badInterval.status).toBe(400);
    expect((await badInterval.json()).error).toMatch(/1-4320/);

    const ok = await putConfig(new Request("http://localhost/api/cloud-backup", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        provider: "turso",
        config: { tursoUrl: "libsql://demo.turso.io", token: "turso-token" },
        intervalMin: 60,
      }),
    }));
    expect(ok.status).toBe(200);
    const body = await ok.json();
    expect(body.provider).toBe("turso");
    expect(body.config.token).toBe("***");
    expect(body.interval_min).toBe(60);
  });

  it("restore requires confirm=true and logs route returns history", async () => {
    authMock.value = true;
    const noConfirm = await restoreRoute(new Request("http://localhost/api/cloud-backup/restore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }));
    expect(noConfirm.status).toBe(400);
    expect((await noConfirm.json()).error).toMatch(/confirm=true/);

    const logsRes = await getLogRoute(new Request("http://localhost/api/cloud-backup/log?limit=5"));
    expect(logsRes.status).toBe(200);
    const logsBody = await logsRes.json();
    expect(Array.isArray(logsBody.logs)).toBe(true);
    expect(logsBody.logs.length).toBeGreaterThan(0);
  });
});
