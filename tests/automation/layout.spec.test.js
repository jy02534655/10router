// 布局一致性回归 spec：导航、页面外壳、共享组件与设计 token。
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { collect, compareToBaseline } from "./layout-checks.mjs";
import { HIDDEN_PAGES } from "./registry.mjs";

// 基线缺失时给出可执行提示，而不是让整个 spec 在 import 阶段挂掉。
let baseline = null;
try {
  baseline = JSON.parse(fs.readFileSync(fileURLToPath(new URL("./layout-baseline.json", import.meta.url)), "utf8"));
} catch {
  baseline = null;
}

describe("布局一致性（静态审计）", () => {
  it("导航、页面与统一布局的硬约束", () => {
    const { hard } = collect();
    expect(hard, `布局硬约束失败：\n${hard.join("\n")}`).toEqual([]);
  });

  it("历史基线不新增回归", () => {
    const current = collect();
    const { violations, stale } = compareToBaseline(current.baseline, baseline);
    if (stale.length) {
      // 修复后提示可以下调基线，不阻塞本次回归。
      console.log(`[layout] 可更新基线：\n- ${stale.join("\n- ")}`);
    }
    expect(violations, `布局一致性新增回归：\n${violations.join("\n")}`).toEqual([]);
  });

  it("导航条目与页面目录一一对应", () => {
    const { nav, pageDirs } = collect();
    const coveredDirs = new Set();
    for (const item of nav) {
      const top = item.href.replace("/dashboard/", "").split("/")[0];
      coveredDirs.add(top);
    }
    for (const dir of pageDirs) {
      const listed = coveredDirs.has(dir);
      const hidden = HIDDEN_PAGES.has(dir);
      expect(listed || hidden, `页面目录 ${dir} 既不在导航，也不在隐藏清单`).toBe(true);
    }
  });
});
