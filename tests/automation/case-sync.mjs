// 根据提交记录自动更新测试用例。
//
// 每次运行前执行：
//   1. 读取上次运行记录（state.json）里的 commit，收集此后的提交 + 工作区改动；
//   2. 把变更文件映射到模块（registry.moduleForPath）；
//   3. 重新扫描每个模块的 API 路由与页面，生成“契约 / 冒烟 / 页面存在”用例；
//   4. 发现未登记的新模块目录，自动挂通用用例并提示补业务用例；
//   5. 输出 specs.generated.json（用例清单）与 routes.generated.js（路由导入表）。
//
// 生成物只包含“结构性用例”；人工业务用例在 cases/ 目录，永不被覆盖。
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MODULES, MODULE_BY_ID, EXCLUDED_MODULES, DASHBOARD_ROOT, moduleForPath } from "./registry.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const STATE_FILE = path.join(HERE, "state.json");
const SPEC_FILE = path.join(HERE, "specs.generated.json");
const ROUTES_FILE = path.join(HERE, "routes.generated.js");

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

function git(args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).trim();
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function readState() {
  return readJson(STATE_FILE, { head: null, updatedAt: null, lastRun: null });
}

function headCommit() {
  try {
    return git(["rev-parse", "HEAD"]);
  } catch {
    return null;
  }
}

// 收集 lastHead..HEAD 的提交（含文件清单），没有 lastHead 时回看最近 20 个提交。
function collectCommits(lastHead) {
  const range = lastHead ? `${lastHead}..HEAD` : "HEAD~20..HEAD";
  let raw = "";
  try {
    raw = git([
      "log",
      range,
      "--name-only",
      "--pretty=format:%x00%H%x1f%cI%x1f%s",
    ]);
  } catch {
    try {
      raw = git(["log", "-n", "20", "HEAD", "--name-only", "--pretty=format:%x00%H%x1f%cI%x1f%s"]);
    } catch {
      return { range, commits: [] };
    }
  }
  const commits = [];
  for (const chunk of raw.split("\u0000")) {
    const text = chunk.trim();
    if (!text) continue;
    const [meta, ...rest] = text.split("\n");
    const [hash, date, subject] = meta.split("\u001f");
    if (!hash) continue;
    const files = rest.map((l) => l.trim()).filter(Boolean);
    commits.push({ hash, date, subject, files });
  }
  return { range, commits };
}

// 工作区改动（含暂存/未暂存/未跟踪），让本地改动也能触发用例同步。
function collectWorkingTree() {
  let out = "";
  try {
    out = git(["status", "--porcelain"]);
  } catch {
    return [];
  }
  const files = [];
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    const raw = line.slice(3).trim();
    const target = raw.includes(" -> ") ? raw.split(" -> ").pop() : raw;
    files.push(target.replace(/^"|"$/g, ""));
  }
  return files;
}

function listFilesRecursive(dir, predicate, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      listFilesRecursive(full, predicate, acc);
    } else if (predicate(full)) {
      acc.push(full);
    }
  }
  return acc;
}

function toRel(file) {
  return path.relative(ROOT, file).replace(/\\/g, "/");
}

function parseRouteMethods(file) {
  const source = fs.readFileSync(file, "utf8");
  const methods = new Set();
  // 兼容三种写法：export function GET / export const GET / export { GET, POST } from ...
  const reExported = new Set(
    [...source.matchAll(/export\s*\{([^}]*)\}\s*from/g)]
      .flatMap((m) => m[1].split(","))
      .map((s) => s.trim().split(/\s+as\s+/).pop()),
  );
  for (const method of HTTP_METHODS) {
    const patterns = [
      new RegExp(`export\\s+async\\s+function\\s+${method}\\b`),
      new RegExp(`export\\s+function\\s+${method}\\b`),
      new RegExp(`export\\s+const\\s+${method}\\s*=`),
    ];
    if (patterns.some((re) => re.test(source)) || reExported.has(method)) methods.add(method);
  }
  return [...methods];
}

// src/app/api/keys/[id]/route.js → { pattern: "/api/keys/:id", key: "keys-id" }
function routeMeta(rel) {
  const withoutPrefix = rel.replace(/^src\/app/, "").replace(/\/route\.js$/, "");
  const segments = withoutPrefix.split("/").filter(Boolean);
  const params = [];
  const pattern = segments
    .map((segment) => {
      const catchAll = segment.match(/^\[\.\.\.(.+)\]$/);
      if (catchAll) {
        params.push(catchAll[1]);
        return `:${catchAll[1]}*`;
      }
      const dynamic = segment.match(/^\[(.+)\]$/);
      if (dynamic) {
        params.push(dynamic[1]);
        return `:${dynamic[1]}`;
      }
      return segment;
    })
    .join("/");
  const key = segments.join("-").replace(/\[|\]|\.\.\./g, "");
  return { pattern: `/${pattern}`, key, params };
}

function rootPageFile(dir) {
  const file = path.join(ROOT, dir, "page.js");
  return fs.existsSync(file) ? `${dir}/page.js` : null;
}

function discoverModules(registeredDirs) {
  const discovered = [];
  const apiRoot = path.join(ROOT, "src/app/api");
  if (fs.existsSync(apiRoot)) {
    for (const entry of fs.readdirSync(apiRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = `src/app/api/${entry.name}`;
      if ([...registeredDirs].some((d) => d === dir || d.startsWith(`${dir}/`))) continue;
      if (EXCLUDED_MODULES.some((m) => m.paths.some((p) => dir.startsWith(p)))) continue;
      discovered.push({ id: `auto-api-${entry.name}`, name: `自动发现 API：${entry.name}`, apiDirs: [dir], pageDirs: [], auto: true });
    }
  }
  const dashRoot = path.join(ROOT, DASHBOARD_ROOT);
  if (fs.existsSync(dashRoot)) {
    for (const entry of fs.readdirSync(dashRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = `${DASHBOARD_ROOT}/${entry.name}`;
      if ([...registeredDirs].some((d) => d === dir || d.startsWith(`${dir}/`))) continue;
      discovered.push({ id: `auto-page-${entry.name}`, name: `自动发现页面：${entry.name}`, apiDirs: [], pageDirs: [dir], auto: true });
    }
  }
  return discovered;
}

function buildModules(changedSet, hasBaseline) {
  const autoModules = [];
  const registeredDirs = new Set();
  for (const mod of MODULES) {
    for (const dir of [...mod.apiDirs, ...mod.pageDirs]) registeredDirs.add(dir);
  }
  const allModules = [
    ...MODULES.map((m) => ({ ...m, auto: false })),
    ...discoverModules(registeredDirs),
  ];

  const routeImports = new Map();
  const warnings = [];

  for (const mod of allModules) {
    const cases = [];
    const apiFiles = [];

    // 1) 路由契约：每个 route.js 导出的 HTTP 方法必须存在且属于当前模块。
    //    未登记模块只汇总一条，避免把几十个无关路由灌进报告；登记模块逐条检查。
    const routeFiles = [];
    for (const dir of mod.apiDirs || []) {
      for (const abs of listFilesRecursive(path.join(ROOT, dir), (f) => f.endsWith("route.js"))) {
        routeFiles.push({ rel: toRel(abs), methods: parseRouteMethods(abs) });
      }
    }
    apiFiles.push(...routeFiles.map(({ rel, methods }) => ({ file: rel, methods })));
    if (mod.auto) {
      cases.push({
        id: `discovered:${mod.id}`,
        kind: "discovered",
        name: `自动发现目录 ${[...(mod.apiDirs || []), ...(mod.pageDirs || [])].join(", ")}（${routeFiles.length} 个路由文件）`,
        routeCount: routeFiles.length,
        routeFiles: routeFiles.map((r) => r.rel),
      });
    } else if ((mod.apiDirs || []).length > 0) {
      // 登记模块每个模块一条契约用例：运行时重新扫描目录，新增路由自动纳入。
      cases.push({
        id: `route-contract:${mod.id}`,
        kind: "route-contract",
        name: `路由契约（${routeFiles.length} 个 route.js）`,
        apiDirs: mod.apiDirs,
        files: routeFiles.map(({ rel, methods }) => ({ file: rel, methods })),
      });
    }

    // 2) 页面存在：模块根目录必须有 page.js。
    for (const dir of mod.pageDirs || []) {
      const page = rootPageFile(dir);
      cases.push({
        id: `page:${dir}`,
        kind: "page",
        name: `页面入口 ${page || `${dir}/page.js`}`,
        file: page || `${dir}/page.js`,
        exists: Boolean(page),
      });
      if (!page) warnings.push(`模块 ${mod.id} 的页面目录缺少 page.js：${dir}`);
    }

    // 3) 冒烟：注册表里声明的安全只读 GET。
    for (const smokePath of mod.smoke || []) {
      cases.push({
        id: `smoke:${mod.id}:${smokePath}`,
        kind: "smoke",
        name: `冒烟 GET ${smokePath}`,
        path: smokePath,
        expectStatus: 200,
      });
    }

    // 4) 提交变更是否命中该模块（用于报告与用例过期提示）。
    const changedFiles = [...changedSet].filter((f) => moduleForPath(f) === mod.id);
    const caseFile = mod.cases ? `tests/automation/cases/${mod.cases}.case.js` : null;
    const caseFileChanged = caseFile ? changedSet.has(caseFile) : false;
    if (mod.auto) {
      autoModules.push(mod);
    } else if (hasBaseline && changedFiles.length > 0 && mod.cases && !caseFileChanged) {
      warnings.push(`模块 ${mod.id} 有 ${changedFiles.length} 个文件变更，但 ${caseFile} 未同步修改——请确认用例仍覆盖新行为`);
    }

    // 5) 收集需要 import 的路由（去重，避免重复 import 同一文件）。
    for (const rel of mod.routes || []) {
      if (!fs.existsSync(path.join(ROOT, rel))) {
        warnings.push(`模块 ${mod.id} 声明的路由文件不存在：${rel}（已跳过 import，相关用例会失败提醒更新）`);
        continue;
      }
      if (!routeImports.has(rel)) routeImports.set(rel, mod.id);
    }

    mod.generatedCases = cases;
    mod.apiFiles = apiFiles;
    mod.changedFiles = changedFiles;
    mod.caseFile = caseFile;
  }

  if (autoModules.length) {
    warnings.push(
      `自动发现 ${autoModules.length} 个未登记目录：${autoModules
        .map((m) => [...(m.apiDirs || []), ...(m.pageDirs || [])].join("/"))
        .join("、")}；已挂通用契约用例，登记到 registry.mjs 后可补业务用例`,
    );
  }

  return { allModules, routeImports, warnings };
}

function renderRoutesFile(routeImports) {
  const entries = [...routeImports.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const lines = [
    "// AUTO-GENERATED by tests/automation/case-sync.mjs — 请勿手改。",
    "// 只 import 注册表里声明、且当前真实存在的路由文件；新增/删除路由后重跑 case-sync 即可更新。",
  ];
  entries.forEach(([rel], index) => {
    lines.push(`import * as r${index} from "@/app/${rel.replace(/^src\/app\//, "")}";`);
  });
  lines.push("", "export const ROUTES = [");
  entries.forEach(([rel, moduleId], index) => {
    const meta = routeMeta(rel);
    lines.push(
      `  { key: ${JSON.stringify(meta.key)}, pattern: ${JSON.stringify(meta.pattern)}, params: ${JSON.stringify(meta.params)}, source: ${JSON.stringify(rel)}, module: ${JSON.stringify(moduleId)}, handlers: r${index} },`,
    );
  });
  lines.push("];", "");
  return lines.join("\n");
}

export function syncCases({ quiet = false } = {}) {
  const state = readState();
  const head = headCommit();
  // 有基线就用它（即使等于 HEAD，也只会收集工作区改动），没有才回看最近 20 个提交。
  const lastHead = state.head || null;
  const { range, commits } = collectCommits(lastHead);
  const workingTree = collectWorkingTree();

  const changed = new Set();
  for (const commit of commits) for (const file of commit.files) changed.add(file);
  for (const file of workingTree) changed.add(file);

  const { allModules, routeImports, warnings } = buildModules(changed, Boolean(state.head));

  // 只对源码文件做“未覆盖”判定；文档/脚本等由 shared 承接。
  // 自动发现的目录也算已覆盖（只是还没登记业务用例），不判失败。
  const autoDirs = allModules
    .filter((m) => m.auto)
    .flatMap((m) => [...(m.apiDirs || []), ...(m.pageDirs || [])]);
  const normalize = (f) => f.replace(/\/$/, "");
  const isCoveredByDiscovery = (f) => autoDirs.some((dir) => normalize(f) === dir || normalize(f).startsWith(`${dir}/`));
  const changedSourceFiles = [...changed].filter((f) => f.startsWith("src/") || f.startsWith("open-sse/"));
  const unmapped = changedSourceFiles.filter((f) => moduleForPath(f) === null && !isCoveredByDiscovery(f));
  const modulesChanged = [...new Set(changedSourceFiles.map((f) => moduleForPath(f)).filter((m) => m && m !== "shared"))];

  // specs.generated.json 只放“结构性用例清单”：保持稳定、便于 review。
  // 每次运行的提交范围/文件清单属于易变信息，写到 syncInfo（run.mjs 用于报告）。
  const spec = {
    version: 1,
    head,
    modulesChanged,
    unmapped,
    warnings,
    excluded: EXCLUDED_MODULES.map((m) => ({ id: m.id, name: m.name, reason: m.reason })),
    modules: allModules.map((m) => ({
      id: m.id,
      name: m.name,
      auto: Boolean(m.auto),
      apiDirs: m.apiDirs || [],
      pageDirs: m.pageDirs || [],
      routes: m.routes || [],
      smoke: m.smoke || [],
      caseFile: m.caseFile,
      changedFiles: m.changedFiles,
      apiFiles: m.apiFiles,
      cases: m.generatedCases,
    })),
  };

  fs.writeFileSync(SPEC_FILE, `${JSON.stringify(spec, null, 2)}\n`, "utf8");

  const routesSource = renderRoutesFile(routeImports);
  const currentRoutes = fs.existsSync(ROUTES_FILE) ? fs.readFileSync(ROUTES_FILE, "utf8") : "";
  if (currentRoutes !== routesSource) fs.writeFileSync(ROUTES_FILE, routesSource, "utf8");

  if (!quiet) {
    console.log(`[case-sync] 提交范围 ${range}｜${commits.length} 个提交｜工作区改动 ${workingTree.length} 个文件`);
    console.log(`[case-sync] 变更模块：${modulesChanged.join(", ") || "无"}｜自动生成用例 ${spec.modules.reduce((n, m) => n + m.cases.length, 0)} 条`);
    if (unmapped.length) console.log(`[case-sync] 未映射源码文件 ${unmapped.length} 个：${unmapped.slice(0, 8).join(", ")}${unmapped.length > 8 ? " …" : ""}`);
    for (const warning of warnings) console.log(`[case-sync] 提示：${warning}`);
  }

  const syncInfo = {
    generatedAt: new Date().toISOString(),
    range,
    lastHead,
    head,
    dirty: workingTree.length > 0,
    commits: commits.map(({ hash, date, subject, files }) => ({ hash, date, subject, files: files.length })),
    changedFiles: [...changed].sort(),
  };

  return { spec, syncInfo, warnings, unmapped };
}

export function markRun({ status, head, summary } = {}) {
  const state = readState();
  // 成功且基线未推进时不重写文件，避免每次运行都产生无意义的 diff。
  if (status === "passed" && state.head && state.head === head && state.lastRun?.status === "passed") return;
  const next = {
    ...state,
    // 失败时不推进基线：下次仍从同一段提交范围同步用例，避免“失败一次就漏掉变更”。
    head: status === "passed" ? head || state.head || null : state.head || null,
    updatedAt: new Date().toISOString(),
    lastRun: {
      at: new Date().toISOString(),
      status: status || "unknown",
      summary: summary || null,
    },
  };
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`, "utf8");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  syncCases();
}
