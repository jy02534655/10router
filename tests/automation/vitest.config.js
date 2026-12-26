// 自动化回归测试专用 vitest 配置。
// 复用 tests/vitest.config.js 的别名与 JSX 转换，再叠加：
//   - 独立 root（本目录），避免扫描全仓测试；
//   - setup.db.mjs 在测试文件加载前把 DATA_DIR 指向临时目录（隔离数据库）；
//   - 串行执行（模块用例按顺序跑，互不抢占同一份 SQLite）。
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import base from "../vitest.config.js";

const dir = fileURLToPath(new URL(".", import.meta.url));

export default mergeConfig(
  base,
  defineConfig({
    root: dir,
    test: {
      include: ["*.spec.test.js"],
      setupFiles: ["./setup.db.mjs"],
      // 首次导入 SQLite 驱动 + 路由模块较慢，给足时间。
      testTimeout: 120_000,
      hookTimeout: 120_000,
      fileParallelism: false,
      sequence: { concurrent: false },
      reporters: ["default"],
    },
  }),
);
