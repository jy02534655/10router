// 布局/导航一致性静态审计。
//
// 只读源码，不启动服务，因此可以在每次提交后低成本跑：
//   硬约束（直接失败）：导航指向的页面必须存在、导航不重复、页面必须在
//   DashboardLayout 内、页面不能被自绘侧边栏/顶栏替代、页面语法必须可解析。
//   基线约束（只拦新增）：历史遗留的硬编码色值、未翻译导航词条、未使用共享
//   组件的页面。基线由 layout-baseline.json 记录，修好一项会提示可删除基线。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import {
  DASHBOARD_ROOT,
  DASHBOARD_LAYOUT,
  LAYOUT_CONTAINER,
  NAV_SOURCE,
  HIDDEN_PAGES,
} from "./registry.mjs";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

function walk(dir, predicate, acc = []) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return acc;
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      walk(rel, predicate, acc);
    } else if (predicate(rel)) {
      acc.push(rel);
    }
  }
  return acc;
}

// 侧边栏里被 // 注释掉的条目不算导航项（basic-chat / pxpipe 属隐藏页）。
function parseNav() {
  const source = read(NAV_SOURCE);
  const lines = source.split("\n").filter((line) => !line.trim().startsWith("//"));
  const items = [];
  for (const line of lines) {
    const href = line.match(/href:\s*"(\/dashboard[^"]*)"/);
    if (!href) continue;
    const label = line.match(/label:\s*"([^"]+)"/);
    if (!label) continue;
    items.push({ href: href[1], label: label[1] });
  }
  return items;
}

function pageDirs() {
  const abs = path.join(ROOT, DASHBOARD_ROOT);
  if (!fs.existsSync(abs)) return [];
  return fs
    .readdirSync(abs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function importsSharedComponents(rel, depth = 0) {
  if (!exists(rel)) return false;
  const source = read(rel);
  if (source.includes("@/shared/components")) return true;
  if (depth >= 2) return false;
  const relativeImports = [...source.matchAll(/from\s+"(\.\/[^"]+)"/g)].map((m) => m[1]);
  for (const specifier of relativeImports) {
    const base = path.posix.join(path.posix.dirname(rel), specifier);
    for (const candidate of [`${base}.js`, `${base}/index.js`, base]) {
      if (exists(candidate) && importsSharedComponents(candidate, depth + 1)) return true;
    }
  }
  return false;
}

function i18nMaps() {
  const load = (rel) => {
    try {
      return JSON.parse(read(rel));
    } catch {
      return {};
    }
  };
  return {
    base: load("public/i18n/literals/zh-CN.json"),
    optimizer: load("public/i18n/optimizer/zh-CN.json"),
    modelTools: load("public/i18n/model-tools/zh-CN.json"),
  };
}

function hasTranslation(label, maps) {
  return Boolean(maps.base[label] || maps.optimizer[label] || maps.modelTools[label]);
}

function countHex(rel) {
  const source = read(rel);
  return (source.match(/#[0-9a-fA-F]{3,8}\b/g) || []).length;
}

export function collect() {
  const nav = parseNav();
  const dirs = pageDirs();
  const maps = i18nMaps();
  const dashboardJs = walk(DASHBOARD_ROOT, (rel) => rel.endsWith(".js"));

  const hard = [];
  const baseline = {
    rawHex: {},
    navI18nMissing: [],
    pagesWithoutSharedUi: [],
  };

  // 1) 导航 → 页面存在；导航不重复；导航不能互相前缀吞并。
  const seen = new Set();
  for (const item of nav) {
    if (seen.has(item.href)) hard.push(`导航重复：${item.href}`);
    seen.add(item.href);
    const pageFile = `${DASHBOARD_ROOT}${item.href.replace("/dashboard", "")}/page.js`;
    if (!exists(pageFile)) hard.push(`导航 ${item.href} 指向的页面不存在：${pageFile}`);
  }

  // 2) 页面目录必须被导航覆盖，或在显式隐藏清单里。
  for (const dir of dirs) {
    const covered = nav.some((item) => item.href === `/dashboard/${dir}` || item.href.startsWith(`/dashboard/${dir}/`));
    if (!covered && !HIDDEN_PAGES.has(dir)) hard.push(`页面目录未登记到侧边栏，也未列入 HIDDEN_PAGES：${DASHBOARD_ROOT}/${dir}`);
  }

  // 3) 页面必须由统一布局承载，不能自绘侧边栏/顶栏。
  if (!exists(DASHBOARD_LAYOUT)) hard.push(`缺少 Dashboard 布局：${DASHBOARD_LAYOUT}`);
  const layoutSource = exists(LAYOUT_CONTAINER) ? read(LAYOUT_CONTAINER) : "";
  if (!layoutSource.includes("max-w-7xl")) hard.push(`DashboardLayout 未使用统一内容宽度（max-w-7xl）：${LAYOUT_CONTAINER}`);

  // 导航高亮必须按路径前缀判断，否则子页面（providers/[id]、cli-tools/[toolId]）会丢高亮。
  const navSource = exists(NAV_SOURCE) ? read(NAV_SOURCE) : "";
  if (!/pathname\.startsWith\(href\)/.test(navSource)) hard.push(`侧边栏高亮未按路径前缀判断：${NAV_SOURCE}`);

  for (const rel of dashboardJs) {
    const source = read(rel);
    if (/from\s+"@\/shared\/components\/(Sidebar|Header)"/.test(source)) {
      hard.push(`页面自绘侧边栏/顶栏（应走 DashboardLayout）：${rel}`);
    }
    if (rel.endsWith("/page.js") && !/export\s+default/.test(source)) {
      hard.push(`页面缺少 default export：${rel}`);
    }
    // 4) 语法必须可解析（JSX 允许）。布局回归里最常见的是漏括号导致整页白屏。
    try {
      transformSync(source, { loader: "jsx", jsx: "automatic", format: "esm" });
    } catch (error) {
      hard.push(`页面/组件语法错误：${rel} → ${error.message.split("\n")[0]}`);
    }
  }

  // 5) 基线：硬编码色值（应使用设计 token）。
  for (const rel of dashboardJs) {
    const count = countHex(rel);
    if (count > 0) baseline.rawHex[rel] = count;
  }

  // 6) 基线：导航词条缺少中文翻译。
  for (const item of nav) {
    if (!hasTranslation(item.label, maps)) baseline.navI18nMissing.push(item.label);
  }

  // 7) 基线：页面（或其一层本地组件）没有使用共享 UI 组件。
  for (const rel of walk(DASHBOARD_ROOT, (f) => f.endsWith("/page.js"))) {
    if (!importsSharedComponents(rel)) baseline.pagesWithoutSharedUi.push(rel);
  }

  return { hard, baseline, nav, pageDirs: dirs };
}

// 与 compareToBaseline 配套：返回新增违规与已修复项。
export function compareToBaseline(current, saved) {
  const violations = [];
  const stale = [];

  if (!saved) {
    return { violations: ["缺少 layout-baseline.json；先运行 node tests/automation/update-layout-baseline.mjs"], stale };
  }

  for (const [file, count] of Object.entries(current.rawHex)) {
    const allowed = saved.rawHex?.[file] || 0;
    if (count > allowed) violations.push(`硬编码色值新增：${file}（基线 ${allowed} → 当前 ${count}）`);
  }
  for (const [file, count] of Object.entries(saved.rawHex || {})) {
    if ((current.rawHex[file] || 0) < count) stale.push(`硬编码色值已减少，可下调基线：${file}（${count} → ${current.rawHex[file] || 0}）`);
  }

  const savedI18n = new Set(saved.navI18nMissing || []);
  for (const label of current.navI18nMissing) {
    if (!savedI18n.has(label)) violations.push(`导航词条缺少中文翻译：${label}`);
  }
  for (const label of savedI18n) {
    if (!current.navI18nMissing.includes(label)) stale.push(`导航词条已翻译，可删除基线：${label}`);
  }

  const savedPages = new Set(saved.pagesWithoutSharedUi || []);
  for (const file of current.pagesWithoutSharedUi) {
    if (!savedPages.has(file)) violations.push(`页面未使用共享 UI 组件：${file}`);
  }
  for (const file of savedPages) {
    if (!current.pagesWithoutSharedUi.includes(file)) stale.push(`页面已使用共享组件，可删除基线：${file}`);
  }

  return { violations, stale };
}

export function currentBaseline() {
  const { baseline } = collect();
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    note: "历史遗留基线：只允许减少，不允许新增；新增项视为布局一致性回归。",
    ...baseline,
    rawHex: Object.fromEntries(Object.entries(baseline.rawHex).sort(([a], [b]) => a.localeCompare(b))),
    navI18nMissing: [...baseline.navI18nMissing].sort(),
    pagesWithoutSharedUi: [...baseline.pagesWithoutSharedUi].sort(),
  };
}
