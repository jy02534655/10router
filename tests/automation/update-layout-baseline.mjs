// 生成/更新布局一致性基线。仅在“确认新增差异可接受”时手动执行：
//   node tests/automation/update-layout-baseline.mjs
// 日常回归不要调用它，否则会把新违规写进基线。
import { writeFileSync } from "node:fs";
import path from "node:path";
import { currentBaseline, ROOT } from "./layout-checks.mjs";

const file = path.join(ROOT, "tests/automation/layout-baseline.json");
const baseline = currentBaseline();
writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
console.log(
  `[layout-baseline] 已写入 ${path.relative(ROOT, file)}：硬编码色值 ${Object.keys(baseline.rawHex).length} 个文件、` +
    `未翻译导航 ${baseline.navI18nMissing.length} 条、未用共享组件页面 ${baseline.pagesWithoutSharedUi.length} 个`,
);
