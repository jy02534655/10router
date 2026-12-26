// 长期自动化回归测试的模块注册表。
//
// 一个模块 = 一个业务面（页面 + API 目录）。这里只放“稳定的元数据”：
//   - apiDirs/pageDirs：变更文件 → 模块的映射依据，也是自动生成用例的扫描范围；
//   - routes：需要真正 import 的路由文件（白名单，避免把 40+ CLI 路由全部拉进进程）；
//   - smoke：安全的只读接口（GET 无参数、不触网），每次运行自动生成冒烟用例；
//   - cases：人工维护的业务用例文件（见 cases/ 目录），可随时按需求增删改。
//
// 新增模块：在 MODULES 里加一项；未登记的 API/页面目录会被 case-sync 自动发现，
// 先挂“契约/冒烟”通用用例，并在报告里提示补业务用例。

export const DASHBOARD_ROOT = "src/app/(dashboard)/dashboard";
export const NAV_SOURCE = "src/shared/components/Sidebar.js";
export const DASHBOARD_LAYOUT = "src/app/(dashboard)/layout.js";
export const LAYOUT_CONTAINER = "src/shared/components/layouts/DashboardLayout.js";

// 这些页面有意不出现在侧边栏（隐藏/实验/入口合并），不是遗漏。
export const HIDDEN_PAGES = new Map([
  ["basic-chat", "侧边栏注释隐藏，保留直达路由"],
  ["pxpipe", "侧边栏注释隐藏，实验功能"],
  ["experimental", "设置内入口，不单独占侧边栏"],
  ["mitm", "由 CLI Tools / 实验页进入"],
  ["profile", "头像菜单进入"],
]);

// 云端同步是外部托管服务，本地没有可写的同步端点；按需求整模块排除。
export const EXCLUDED_MODULES = [
  {
    id: "cloud-sync",
    name: "云端同步",
    reason: "外部云端同步服务，本地不做功能测试；仅允许静态引用检查",
    paths: ["src/app/api/sync", "src/app/api/cloud", "cloud/", "src/lib/cloud"],
  },
];

// 共享代码：任何模块都可能受影响，变更时映射到 shared 而不是报“未覆盖”。
export const SHARED_PATH_PREFIXES = [
  "src/shared/",
  "src/lib/",
  "src/i18n/",
  "src/store/",
  "src/sse/",
  "src/models/",
  "src/mitm/",
  "open-sse/",
  "public/i18n/",
  "scripts/",
  "tests/",
  "docs/",
  "tools/",
  "providers/",
  ".github/",
  "AGENTS.md",
  "CLAUDE.md",
  "README.md",
  "package.json",
  "package-lock.json",
  "next.config.mjs",
  "vitest.config.js",
  "eslint.config.mjs",
  "jsconfig.json",
  "custom-server.js",
];

export const MODULES = [
  {
    id: "endpoint-keys",
    name: "端点与密钥",
    apiDirs: ["src/app/api/keys"],
    pageDirs: [`${DASHBOARD_ROOT}/endpoint`],
    navHrefs: ["/dashboard/endpoint"],
    routes: ["src/app/api/keys/route.js", "src/app/api/keys/[id]/route.js"],
    smoke: ["/api/keys"],
    cases: "keys",
  },
  {
    id: "providers",
    name: "供应商与连接",
    apiDirs: ["src/app/api/providers", "src/app/api/provider-nodes"],
    pageDirs: [`${DASHBOARD_ROOT}/providers`],
    navHrefs: ["/dashboard/providers"],
    routes: [
      "src/app/api/providers/route.js",
      "src/app/api/providers/[id]/route.js",
      "src/app/api/provider-nodes/route.js",
      "src/app/api/provider-nodes/[id]/route.js",
    ],
    smoke: ["/api/providers", "/api/provider-nodes"],
    cases: "providers",
  },
  {
    id: "combos",
    name: "组合与适配器",
    apiDirs: ["src/app/api/combos"],
    pageDirs: [`${DASHBOARD_ROOT}/combos`],
    navHrefs: ["/dashboard/combos"],
    routes: ["src/app/api/combos/route.js", "src/app/api/combos/[id]/route.js"],
    smoke: ["/api/combos"],
    cases: "combos",
  },
  {
    id: "optimizer",
    name: "智能路由",
    apiDirs: ["src/app/api/optimizer"],
    pageDirs: [`${DASHBOARD_ROOT}/optimizer`],
    navHrefs: ["/dashboard/optimizer"],
    routes: ["src/app/api/optimizer/route.js"],
    smoke: ["/api/optimizer"],
    cases: "optimizer",
  },
  {
    id: "model-tools",
    name: "模型工具",
    apiDirs: ["src/app/api/model-tools"],
    pageDirs: [`${DASHBOARD_ROOT}/model-tools`],
    navHrefs: ["/dashboard/model-tools"],
    routes: ["src/app/api/model-tools/route.js"],
    smoke: ["/api/model-tools"],
    cases: "model-tools",
  },
  {
    id: "usage",
    name: "用量统计",
    apiDirs: ["src/app/api/usage"],
    pageDirs: [`${DASHBOARD_ROOT}/usage`],
    navHrefs: ["/dashboard/usage"],
    routes: [
      "src/app/api/usage/dashboard/route.js",
      "src/app/api/usage/history/route.js",
      "src/app/api/usage/logs/route.js",
      "src/app/api/usage/request-logs/route.js",
    ],
    smoke: ["/api/usage/dashboard", "/api/usage/history", "/api/usage/logs", "/api/usage/request-logs"],
    cases: "usage",
  },
  {
    id: "quota",
    name: "配额追踪",
    apiDirs: ["src/app/api/external-quota"],
    pageDirs: [`${DASHBOARD_ROOT}/quota`],
    navHrefs: ["/dashboard/quota"],
    routes: ["src/app/api/external-quota/[source]/route.js"],
    smoke: [],
    cases: "quota",
  },
  {
    id: "cli-tools",
    name: "CLI 工具",
    apiDirs: ["src/app/api/cli-tools"],
    pageDirs: [`${DASHBOARD_ROOT}/cli-tools`],
    navHrefs: ["/dashboard/cli-tools"],
    routes: [
      "src/app/api/cli-tools/all-statuses/route.js",
      "src/app/api/cli-tools/claude-settings/route.js",
    ],
    smoke: ["/api/cli-tools/all-statuses"],
    cases: "cli-tools",
  },
  {
    id: "proxy-pools",
    name: "代理池",
    apiDirs: ["src/app/api/proxy-pools"],
    pageDirs: [`${DASHBOARD_ROOT}/proxy-pools`],
    navHrefs: ["/dashboard/proxy-pools"],
    routes: ["src/app/api/proxy-pools/route.js", "src/app/api/proxy-pools/[id]/route.js"],
    smoke: ["/api/proxy-pools"],
    cases: "proxy-pools",
  },
  {
    id: "translator",
    name: "翻译器",
    apiDirs: ["src/app/api/translator"],
    pageDirs: [`${DASHBOARD_ROOT}/translator`],
    navHrefs: ["/dashboard/translator"],
    routes: ["src/app/api/translator/load/route.js", "src/app/api/translator/save/route.js"],
    smoke: [],
    cases: "translator",
  },
  {
    id: "console-log",
    name: "控制台日志",
    apiDirs: [],
    pageDirs: [`${DASHBOARD_ROOT}/console-log`],
    navHrefs: ["/dashboard/console-log"],
    routes: ["src/app/api/usage/logs/route.js"],
    smoke: ["/api/usage/logs"],
    cases: "console-log",
  },
  {
    id: "settings",
    name: "设置与安全",
    apiDirs: ["src/app/api/settings", "src/app/api/security"],
    pageDirs: [],
    navHrefs: [],
    routes: [
      "src/app/api/settings/route.js",
      "src/app/api/settings/require-login/route.js",
      "src/app/api/security/status/route.js",
    ],
    smoke: ["/api/settings", "/api/settings/require-login", "/api/security/status"],
    cases: "settings",
  },
  {
    id: "catalog",
    name: "公告/标签/价格目录",
    apiDirs: ["src/app/api/announcements", "src/app/api/tags", "src/app/api/pricing"],
    pageDirs: [],
    navHrefs: [],
    routes: [
      "src/app/api/announcements/route.js",
      "src/app/api/tags/route.js",
      "src/app/api/pricing/route.js",
    ],
    smoke: ["/api/announcements", "/api/tags", "/api/pricing"],
    cases: "catalog",
  },
  {
    id: "relay-api",
    name: "OpenAI 兼容转发",
    apiDirs: ["src/app/api/v1", "src/app/api/v1beta"],
    pageDirs: [],
    navHrefs: [],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "system",
    name: "系统与健康检查",
    apiDirs: ["src/app/api/health", "src/app/api/version", "src/app/api/models", "src/app/api/init"],
    pageDirs: [],
    navHrefs: [],
    routes: [
      "src/app/api/health/route.js",
      "src/app/api/version/route.js",
      "src/app/api/models/route.js",
      "src/app/api/init/route.js",
    ],
    smoke: ["/api/health", "/api/version", "/api/models"],
    cases: "system",
  },
  {
    id: "session-pool",
    name: "会话池",
    apiDirs: ["src/app/api/cookie-sites"],
    pageDirs: [],
    navHrefs: [],
    routes: ["src/app/api/cookie-sites/route.js"],
    smoke: ["/api/cookie-sites"],
    cases: "session-pool",
  },
  {
    id: "media-providers",
    name: "媒体供应商",
    apiDirs: ["src/app/api/media-providers"],
    pageDirs: [`${DASHBOARD_ROOT}/media-providers/web`],
    navHrefs: ["/dashboard/media-providers/web"],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "token-saver",
    name: "Token 节省",
    apiDirs: [],
    pageDirs: [`${DASHBOARD_ROOT}/token-saver`],
    navHrefs: ["/dashboard/token-saver"],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "skills",
    name: "技能市场",
    apiDirs: [],
    pageDirs: [`${DASHBOARD_ROOT}/skills`],
    navHrefs: ["/dashboard/skills"],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "pxpipe",
    name: "PXPIPE",
    apiDirs: ["src/app/api/pxpipe"],
    pageDirs: [`${DASHBOARD_ROOT}/pxpipe`],
    navHrefs: [],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "experimental",
    name: "实验功能",
    apiDirs: [],
    pageDirs: [`${DASHBOARD_ROOT}/experimental`],
    navHrefs: [],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "mitm",
    name: "MITM",
    apiDirs: [],
    pageDirs: [`${DASHBOARD_ROOT}/mitm`],
    navHrefs: [],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "basic-chat",
    name: "基础对话",
    apiDirs: [],
    pageDirs: [`${DASHBOARD_ROOT}/basic-chat`],
    navHrefs: [],
    routes: [],
    smoke: [],
    cases: null,
  },
  {
    id: "profile",
    name: "个人资料",
    apiDirs: [],
    pageDirs: [`${DASHBOARD_ROOT}/profile`],
    navHrefs: [],
    routes: [],
    smoke: [],
    cases: null,
  },
];

export const MODULE_BY_ID = new Map(MODULES.map((m) => [m.id, m]));

// 找出某个仓库相对路径归属的模块（用于提交记录 → 用例更新）。
export function moduleForPath(file) {
  const normalized = file.replace(/\\/g, "/");
  for (const mod of MODULES) {
    for (const dir of [...mod.apiDirs, ...mod.pageDirs]) {
      if (normalized === dir || normalized.startsWith(`${dir}/`)) return mod.id;
    }
  }
  for (const excluded of EXCLUDED_MODULES) {
    if (excluded.paths.some((p) => normalized === p || normalized.startsWith(p))) return excluded.id;
  }
  if (SHARED_PATH_PREFIXES.some((p) => normalized === p || normalized.startsWith(p))) return "shared";
  // src/app 下的全局壳（根 layout/page/login/landing/proxy 等）不属于任何业务模块，
  // 归入 shared，避免它们变更时被误判成“未覆盖源码”。
  if (normalized.startsWith("src/app/")) return "shared";
  return null;
}
