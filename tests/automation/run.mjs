// 长期自动化回归测试入口。
//
//   node tests/automation/run.mjs                 # 同步用例 + 跑全部模块
//   node tests/automation/run.mjs --module keys   # 只跑某个模块（仍会跑布局审计）
//   node tests/automation/run.mjs --no-sync       # 不根据提交记录更新用例
//   node tests/automation/run.mjs --update-baseline
//
// 退出码与 vitest 一致：0 = 全部通过，1 = 有用例失败。
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { syncCases, markRun } from "./case-sync.mjs";
import { currentBaseline } from "./layout-checks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const REPORT_DIR = path.join(HERE, "report");
const VITEST = path.join(ROOT, "tests/node_modules/vitest/vitest.mjs");
const CONFIG = path.join(HERE, "vitest.config.js");

function parseArgs(argv) {
  const args = { module: null, sync: true, updateBaseline: false, quiet: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--module") args.module = argv[++i];
    else if (arg === "--no-sync") args.sync = false;
    else if (arg === "--update-baseline") args.updateBaseline = true;
    else if (arg === "--quiet") args.quiet = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
  }
  return args;
}

function printHelp() {
  console.log(`用法：node tests/automation/run.mjs [选项]

  --module <id>       只跑指定模块（id 可写全名或后缀，如 keys / providers）
  --no-sync           不根据提交记录更新用例，复用 specs.generated.json
  --update-baseline   先更新布局基线，再跑测试
  --quiet             减少 case-sync 日志
  --help, -h          显示本帮助

用例调整：编辑 tests/automation/cases/*.case.js；模块登记见 tests/automation/registry.mjs。`);
}

function ensureReportDir() {
  fs.mkdirSync(REPORT_DIR, { recursive: true });
}

function groupOf(assertion) {
  const titles = assertion.ancestorTitles || [];
  if (titles[0]?.startsWith("自动化回归：模块功能")) return titles[1] || "未分组";
  if (titles[0]?.startsWith("自动化回归：模块交互")) return "模块交互";
  if (titles[0]?.startsWith("自动化回归：提交覆盖")) return "覆盖与清理";
  if (titles[0]?.startsWith("布局一致性")) return "布局一致性";
  return titles[0] || "未分组";
}

function summarize(vitestJson, spec, syncInfo, vitestStatus, elapsedMs) {
  const assertions = (vitestJson.testResults || []).flatMap((file) =>
    (file.assertionResults || []).map((a) => ({
      fullName: a.fullName,
      title: a.title,
      ancestorTitles: a.ancestorTitles || [],
      status: a.status,
      duration: a.duration || 0,
      failureMessages: a.failureMessages || [],
    })),
  );
  const groups = new Map();
  for (const a of assertions) {
    const group = groupOf(a);
    if (!groups.has(group)) groups.set(group, { group, total: 0, passed: 0, failed: 0, skipped: 0, duration: 0 });
    const entry = groups.get(group);
    entry.total += 1;
    entry.duration += a.duration;
    if (a.status === "passed") entry.passed += 1;
    else if (a.status === "failed") entry.failed += 1;
    else entry.skipped += 1;
  }
  const failed = assertions.filter((a) => a.status === "failed");
  return {
    generatedAt: new Date().toISOString(),
    commit: spec.head,
    range: syncInfo.range,
    dirty: syncInfo.dirty,
    elapsedMs,
    exitCode: vitestStatus,
    totals: {
      total: assertions.length,
      passed: assertions.filter((a) => a.status === "passed").length,
      failed: failed.length,
      skipped: assertions.filter((a) => a.status !== "passed" && a.status !== "failed").length,
    },
    groups: [...groups.values()].sort((a, b) => a.group.localeCompare(b.group)),
    failures: failed.map((a) => ({
      name: a.fullName,
      message: (a.failureMessages[0] || "").split("\n").slice(0, 6).join("\n"),
    })),
    coverage: {
      modules: spec.modules.length,
      autoModules: spec.modules.filter((m) => m.auto).length,
      generatedCases: spec.modules.reduce((n, m) => n + m.cases.length, 0),
      modulesChanged: spec.modulesChanged,
      unmapped: spec.unmapped,
      excluded: spec.excluded,
    },
    warnings: spec.warnings,
  };
}

function renderMarkdown(report) {
  const lines = [
    "# 自动化回归报告",
    "",
    `- 生成时间：${report.generatedAt}`,
    `- 提交：\`${report.commit || "unknown"}\`（范围 ${report.range}${report.dirty ? "，含工作区改动" : ""}）`,
    `- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`,
    `- 结果：**${report.totals.passed} 通过 / ${report.totals.failed} 失败 / ${report.totals.total} 总计**`,
    "",
    "## 分组结果",
    "",
    "| 分组 | 通过 | 失败 | 跳过 | 耗时 |",
    "|---|---:|---:|---:|---:|",
  ];
  for (const g of report.groups) {
    lines.push(`| ${g.group} | ${g.passed} | ${g.failed} | ${g.skipped} | ${(g.duration / 1000).toFixed(1)}s |`);
  }

  if (report.failures.length) {
    lines.push("", "## 失败用例", "");
    for (const failure of report.failures) {
      lines.push(`### ${failure.name}`, "", "```", failure.message, "```", "");
    }
  }

  lines.push("", "## 用例自动更新", "");
  lines.push(`- 扫描模块：${report.coverage.modules} 个（自动发现 ${report.coverage.autoModules} 个）`);
  lines.push(`- 自动生成用例：${report.coverage.generatedCases} 条`);
  lines.push(`- 本次提交涉及的模块：${report.coverage.modulesChanged.join(", ") || "无"}`);
  lines.push(`- 未映射源码文件：${report.coverage.unmapped.length ? report.coverage.unmapped.join(", ") : "无"}`);
  lines.push(`- 排除模块：${report.coverage.excluded.map((m) => `${m.name}（${m.id}）`).join("、") || "无"}`);

  if (report.warnings.length) {
    lines.push("", "## 提示", "");
    for (const warning of report.warnings) lines.push(`- ${warning}`);
  }
  lines.push("");
  return lines.join("\n");
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }
  ensureReportDir();

  if (args.updateBaseline) {
    const baseline = currentBaseline();
    fs.writeFileSync(path.join(HERE, "layout-baseline.json"), `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
    console.log("[run] 已更新布局基线 layout-baseline.json");
  }

  let syncInfo = { range: "未同步（--no-sync）", dirty: false };
  let spec;
  if (args.sync) {
    const synced = syncCases({ quiet: args.quiet });
    spec = synced.spec;
    syncInfo = synced.syncInfo;
  } else {
    spec = JSON.parse(fs.readFileSync(path.join(HERE, "specs.generated.json"), "utf8"));
  }

  if (!fs.existsSync(VITEST)) {
    console.error(`[run] 找不到 vitest：${VITEST}（先在 tests/ 执行 npm install）`);
    process.exit(2);
  }

  const outputFile = path.join(REPORT_DIR, "vitest-results.json");
  const startedAt = Date.now();
  const child = spawnSync(
    process.execPath,
    [VITEST, "run", "--config", CONFIG, "--reporter=json", `--outputFile=${outputFile}`],
    {
      cwd: HERE,
      stdio: "inherit",
      env: {
        ...process.env,
        ...(args.module ? { AUTO_TEST_MODULE: args.module } : {}),
      },
    },
  );
  const status = child.status ?? 1;
  const elapsedMs = Date.now() - startedAt;

  let vitestJson = { testResults: [] };
  try {
    vitestJson = JSON.parse(fs.readFileSync(outputFile, "utf8"));
  } catch (error) {
    console.error(`[run] 无法解析 vitest 结果：${error.message}`);
  }

  const report = summarize(vitestJson, spec, syncInfo, status, elapsedMs);
  report.exitCode = status;
  report.moduleFilter = args.module || null;

  fs.writeFileSync(path.join(REPORT_DIR, "latest.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  fs.writeFileSync(path.join(REPORT_DIR, "latest.md"), renderMarkdown(report), "utf8");
  fs.appendFileSync(
    path.join(REPORT_DIR, "history.jsonl"),
    `${JSON.stringify({ at: report.generatedAt, commit: report.commit, ...report.totals, failed: report.failures.map((f) => f.name) })}\n`,
    "utf8",
  );

  markRun({
    status: status === 0 ? "passed" : "failed",
    head: spec.head,
    summary: report.totals,
  });

  console.log("");
  console.log(`[run] ${report.totals.passed} 通过 / ${report.totals.failed} 失败 / ${report.totals.total} 总计（${(elapsedMs / 1000).toFixed(1)}s）`);
  for (const group of report.groups) {
    console.log(`[run]   ${group.group}：${group.passed}/${group.total}${group.failed ? `（失败 ${group.failed}）` : ""}`);
  }
  if (report.warnings.length) console.log(`[run] 提示 ${report.warnings.length} 条，详见 report/latest.md`);
  console.log(`[run] 报告：${path.relative(ROOT, path.join(REPORT_DIR, "latest.md"))}`);
  process.exit(status);
}

main();
