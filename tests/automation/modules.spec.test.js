// 自动化回归测试主 spec。
//
// 用例来源分两层：
//   1) 人工业务用例（cases/*.case.js）——按需求随时调整；
//   2) 自动生成用例（specs.generated.json）——case-sync 依据当前路由/页面与
//      提交记录生成，模块新增路由会自动纳入契约检查。
//
// 每个模块按注册表顺序串行执行；所有测试数据带 __auto_<runTag>_ 前缀，
// 最后统一删除并断言零残留。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import specs from "./specs.generated.json";
import { createHarness } from "./harness.mjs";
import { MODULES } from "./registry.mjs";
import { CASES, INTERACTION_CASES } from "./cases/index.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"];

const harness = createHarness();
const moduleFilter = process.env.AUTO_TEST_MODULE || null;
const matchesFilter = (m) =>
  !moduleFilter || m.id === moduleFilter || m.id.startsWith(`${moduleFilter}-`) || m.id.endsWith(`-${moduleFilter}`);
const modulesToRun = specs.modules.filter(matchesFilter);

function scanRouteFiles(apiDirs = []) {
  const found = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "route.js") {
        const source = fs.readFileSync(full, "utf8");
        const reExported = new Set(
          [...source.matchAll(/export\s*\{([^}]*)\}\s*from/g)]
            .flatMap((m) => m[1].split(","))
            .map((s) => s.trim().split(/\s+as\s+/).pop()),
        );
        const methods = HTTP_METHODS.filter(
          (method) =>
            new RegExp(`export\\s+(?:async\\s+)?(?:function|const)\\s+${method}\\b`).test(source) ||
            reExported.has(method),
        );
        found.push({ file: path.relative(ROOT, full).replace(/\\/g, "/"), methods });
      }
    }
  };
  for (const dir of apiDirs) walk(path.join(ROOT, dir));
  return found;
}

beforeAll(async () => {
  if (process.env.AUTO_TEST_DATA_DIR && process.env.AUTO_TEST_ALLOW_SHARED !== "1") {
    throw new Error(
      "AUTO_TEST_DATA_DIR 指向非临时目录时，必须显式设置 AUTO_TEST_ALLOW_SHARED=1；否则测试数据会写进真实数据库。",
    );
  }
  await harness.init();
});

afterAll(async () => {
  // 双保险：最终用例失败时也要尽量扫干净，并关闭连接删除临时目录。
  // init 失败（例如误指共享目录）时 cleanup 无连接可用，不能掩盖原始错误。
  try {
    await harness.cleanup();
  } catch {
    // 由最终清理用例负责断言残留；这里只保证 afterAll 不抛二次错误。
  }
  await harness.dispose();
});

describe("自动化回归：模块功能", () => {
  if (moduleFilter && modulesToRun.length === 0) {
    it(`指定的模块 ${moduleFilter} 不存在于用例清单`, () => {
      expect.fail(`未找到模块 ${moduleFilter}；可用模块：${specs.modules.map((m) => m.id).join(", ")}`);
    });
  }
  for (const moduleSpec of modulesToRun) {
    const curated = CASES[moduleSpec.id] || [];
    describe(`${moduleSpec.name}（${moduleSpec.id}${moduleSpec.auto ? "，自动发现" : ""}）`, () => {
      for (const testCase of curated) {
        it(`[业务] ${testCase.name}`, async () => {
          await testCase.run(harness, expect);
        });
      }

      for (const generated of moduleSpec.cases) {
        if (generated.kind === "route-contract") {
          it(`[契约] ${generated.name}`, () => {
            const routes = scanRouteFiles(generated.apiDirs);
            expect(routes.length).toBeGreaterThan(0);
            const empty = routes.filter((r) => r.methods.length === 0);
            expect(empty.map((r) => r.file)).toEqual([]);

            const patterns = new Set();
            for (const route of routes) {
              const pattern = route.file
                .replace(/^src\/app/, "")
                .replace(/\/route\.js$/, "")
                .replace(/\[\.\.\.(.+?)\]/g, ":$1*")
                .replace(/\[(.+?)\]/g, ":$1");
              expect(patterns.has(pattern), `重复路由定义：${pattern}`).toBe(false);
              patterns.add(pattern);
            }
          });
        } else if (generated.kind === "smoke") {
          it(`[冒烟] ${generated.name}`, async () => {
            const res = await harness.get(generated.path);
            expect(res.status, `${generated.path} → ${res.status} ${res.text.slice(0, 200)}`).toBe(generated.expectStatus);
            expect(res.json, `${generated.path} 未返回 JSON`).not.toBeUndefined();
          });
        } else if (generated.kind === "page") {
          it(`[页面] ${generated.name}`, () => {
            expect(generated.exists, `缺少页面文件 ${generated.file}`).toBe(true);
            expect(fs.existsSync(path.join(ROOT, generated.file))).toBe(true);
          });
        } else if (generated.kind === "discovered") {
          it(`[发现] ${generated.name}`, () => {
            const dirs = [...(moduleSpec.apiDirs || []), ...(moduleSpec.pageDirs || [])];
            expect(dirs.length).toBeGreaterThan(0);
            for (const dir of dirs) expect(fs.existsSync(path.join(ROOT, dir))).toBe(true);
          });
        }
      }
    });
  }
});

const interactionCases = moduleFilter ? [] : INTERACTION_CASES;
if (interactionCases.length > 0) {
  describe("自动化回归：模块交互", () => {
    for (const testCase of interactionCases) {
      it(`[交互] ${testCase.name}`, async () => {
        await testCase.run(harness, expect);
      });
    }
  });
}

describe("自动化回归：提交覆盖与数据清理", () => {
  it("提交记录里的源码变更都能映射到模块或共享区", () => {
    expect(specs.unmapped, `未映射源码文件：${specs.unmapped.join(", ")}`).toEqual([]);
  });

  it("清理逻辑能按前缀回收残留数据", async () => {
    // 故意创建一个不主动删除的密钥，验证前缀扫描兜底确实生效。
    const res = await harness.post("/api/keys", { name: harness.name("leftover") });
    expect(res.status).toBe(201);
  });

  it("测试数据全部删除且无残留", async () => {
    const result = await harness.cleanup();
    const leftovers = Object.entries(result.leftovers).filter(([, count]) => count > 0);
    expect(leftovers, `残留测试数据：${JSON.stringify(result.leftovers)}`).toEqual([]);
    // 至少验证清理路径真的执行过（创建过数据时应有删除统计）。
    expect(result.removed).toBeTypeOf("object");
    expect(result.removed.apiKeys || 0).toBeGreaterThanOrEqual(1);
  });
});

// 供 run.mjs 读取的模块顺序（与执行顺序一致）。
export const MODULE_ORDER = [...MODULES.map((m) => m.id), ...specs.modules.filter((m) => m.auto).map((m) => m.id)];
