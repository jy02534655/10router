// 模块测试运行时。
//
// 不启动 Next 服务器：直接 import 路由模块，用标准 Request 调用导出的
// GET/POST/...（与 tests/unit 里既有做法一致），好处是快、无端口占用、
// DATA_DIR 可完全隔离；代价是中间件鉴权不参与，所以用例只测路由自身行为。
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { ROUTES } from "./routes.generated.js";

const ORIGIN = "http://127.0.0.1:20128";

function splitPath(raw) {
  const url = new URL(raw, ORIGIN);
  return { pathname: url.pathname, search: url.search };
}

// 精确路由优先于动态路由，避免 /api/keys 被 /api/keys/:id 抢走。
const SORTED_ROUTES = [...ROUTES].sort((a, b) => {
  const pa = (a.pattern.match(/:/g) || []).length;
  const pb = (b.pattern.match(/:/g) || []).length;
  if (pa !== pb) return pa - pb;
  return b.pattern.length - a.pattern.length;
});

function matchRoute(pathname) {
  const querySegments = pathname.split("/").filter(Boolean);
  for (const route of SORTED_ROUTES) {
    const patternSegments = route.pattern.split("/").filter(Boolean);
    const hasCatchAll = patternSegments.some((s) => s.endsWith("*"));
    if (!hasCatchAll && patternSegments.length !== querySegments.length) continue;
    const params = {};
    let matched = true;
    for (let i = 0; i < patternSegments.length; i += 1) {
      const segment = patternSegments[i];
      if (segment.startsWith(":")) {
        const name = segment.slice(1);
        if (name.endsWith("*")) {
          params[name.slice(0, -1)] = querySegments.slice(i);
          break;
        }
        if (querySegments[i] === undefined) {
          matched = false;
          break;
        }
        params[name] = decodeURIComponent(querySegments[i]);
      } else if (segment !== querySegments[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return { route, params };
  }
  return null;
}

async function readResponse(response) {
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    text,
    json,
  };
}

export function createHarness() {
  const runTag = `atauto${crypto.randomBytes(4).toString("hex")}`;
  const namePrefix = `__auto_${runTag}_`;
  let db = null;
  let adapter = null;
  const created = [];

  const harness = {
    runTag,
    namePrefix,
    origin: ORIGIN,
    get db() {
      if (!db) throw new Error("harness 未初始化：请在 beforeAll 里 await harness.init()");
      return db;
    },
    get adapter() {
      if (!adapter) throw new Error("harness 未初始化：请在 beforeAll 里 await harness.init()");
      return adapter;
    },
    name(suffix) {
      return `${namePrefix}${suffix}`;
    },
    nodePrefix(suffix = "") {
      return `${runTag}${suffix}`.toLowerCase();
    },
    track(kind, id) {
      if (id) created.push({ kind, id });
    },
    async init() {
      db = await import("@/lib/db/index.js");
      await db.initDb();
      const { getAdapter } = await import("@/lib/db/driver.js");
      adapter = await getAdapter();
      return harness;
    },
    // 直接调用路由处理器；返回 {status, json, text, headers}。
    async http(method, path, options = {}) {
      const { pathname, search } = splitPath(path);
      const match = matchRoute(pathname);
      if (!match) {
        throw new Error(`自动化测试未注册路由：${method} ${pathname}（检查 registry.mjs 的 routes 列表，或运行 case-sync）`);
      }
      const handler = match.route.handlers[method];
      if (typeof handler !== "function") {
        throw new Error(`路由 ${match.route.source} 未导出 ${method}（${pathname}）`);
      }
      const init = { method, headers: { ...(options.headers || {}) } };
      if (options.body !== undefined) {
        init.headers["content-type"] = init.headers["content-type"] || "application/json";
        init.body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
      }
      const request = new NextRequest(`${ORIGIN}${pathname}${search}`, init);
      const response = await handler(request, { params: Promise.resolve(match.params) });
      return readResponse(response);
    },
    get(path, options) {
      return harness.http("GET", path, options);
    },
    post(path, body, options = {}) {
      return harness.http("POST", path, { ...options, body });
    },
    put(path, body, options = {}) {
      return harness.http("PUT", path, { ...options, body });
    },
    patch(path, body, options = {}) {
      return harness.http("PATCH", path, { ...options, body });
    },
    del(path, options = {}) {
      return harness.http("DELETE", path, options);
    },
    // 删除本次运行创建的全部测试数据，并返回残留统计。
    // 名称统一带 __auto_<runTag>_ 前缀，即使某个用例中途失败也能扫干净。
    async cleanup() {
      const like = `${namePrefix}%`;
      const usageEndpoint = `/auto-test/${runTag}/%`;
      const removed = {};
      const count = (table, where, params) => {
        const row = adapter.get(`SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ""}`, params);
        return row?.n || 0;
      };
      const del = (table, where, params) => {
        const before = count(table, where, params);
        if (before > 0) adapter.run(`DELETE FROM ${table} WHERE ${where}`, params);
        removed[table] = (removed[table] || 0) + before;
      };

      del("apiKeys", "name LIKE ?", [like]);
      del("combos", "name LIKE ?", [like]);
      del("providerConnections", "name LIKE ?", [like]);
      del("providerNodes", "name LIKE ?", [like]);
      del("proxyPools", "data LIKE ?", [`%${namePrefix}%`]);
      del("_meta", "key LIKE ?", [`externalQuota.${runTag}%`]);
      del("usageHistory", "endpoint LIKE ? OR provider LIKE ? OR model LIKE ?", [usageEndpoint, `${namePrefix}%`, `${namePrefix}%`]);
      // kv 里的自定义模型/别名等派生数据（按节点 id 前缀记录）。
      del("kv", "key LIKE ?", [`${runTag}%`]);

      const leftovers = {
        apiKeys: count("apiKeys", "name LIKE ?", [like]),
        combos: count("combos", "name LIKE ?", [like]),
        providerConnections: count("providerConnections", "name LIKE ?", [like]),
        providerNodes: count("providerNodes", "name LIKE ?", [like]),
        proxyPools: count("proxyPools", "data LIKE ?", [`%${namePrefix}%`]),
        externalQuota: count("_meta", "key LIKE ?", [`externalQuota.${runTag}%`]),
        usageHistory: count("usageHistory", "endpoint LIKE ?", [usageEndpoint]),
      };
      return { removed, leftovers, created: created.length };
    },
    // 关闭 SQLite 连接后删除临时数据目录。
    // Windows 上打开的 SQLite 文件删不掉，必须显式 close，否则 afterAll 的
    // rmSync 会静默失败并在 %TEMP% 留下 10router-autotest-* 目录。
    async dispose() {
      try {
        if (adapter && typeof adapter.close === "function") adapter.close();
      } catch {
        // 关闭失败不阻塞清理，交给下面的重试。
      }
      if (global._dbAdapter) {
        global._dbAdapter.instance = null;
        global._dbAdapter.initPromise = null;
      }
      if (process.env.AUTO_TEST_DATA_DIR) return; // 显式目录由调用方管理
      const dir = process.env.DATA_DIR;
      if (!dir || !path.basename(dir).startsWith("10router-autotest-")) return;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
          return;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
    },
  };

  return harness;
}

export { matchRoute };
