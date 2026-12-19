// P1-12：规则引擎模块只加载一次，高频错误下复用同一个 Promise；加载失败要可见并可重试。
import { afterEach, describe, expect, it, vi } from "vitest";
import { _getRuleEngineModulePromise } from "@/sse/services/optimizerRuntime.js";

// mock 工厂只能读取 hoisted 状态，用于模拟“第一次失败、第二次成功”。
const loaderState = vi.hoisted(() => ({ attempts: 0 }));

afterEach(() => {
  // 恢复被替换的规则引擎模块，避免影响其它用例。
  vi.doUnmock("@/lib/optimizer/ruleEngine.js");
  vi.resetModules();
  vi.restoreAllMocks();
});

describe("ruleEngine 预加载", () => {
  it("重复调用返回同一个 Promise，模块只解析一次", async () => {
    const first = _getRuleEngineModulePromise();
    const second = _getRuleEngineModulePromise();
    // 同一个 Promise 实例，不再每次 onResult 都创建新的。
    expect(first).toBe(second);
    const mod = await first;
    expect(typeof mod.handleRuleEngineOutcome).toBe("function");
    // 解析完成后仍复用同一个 Promise。
    expect(_getRuleEngineModulePromise()).toBe(first);
  });

  it("加载失败会清空缓存、记录 RULE_ENGINE_LOAD_FAILED，并在下一次调用重试成功", async () => {
    vi.resetModules();
    // 第一次工厂抛错模拟模块加载失败，第二次返回可用模块。
    loaderState.attempts = 0;
    vi.doMock("@/lib/optimizer/ruleEngine.js", () => {
      loaderState.attempts += 1;
      if (loaderState.attempts === 1) throw new Error("import boom");
      return { handleRuleEngineOutcome: () => "ok" };
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // 重新加载运行时，确保使用本轮 mock 的 loader。
    const runtime = await import("@/sse/services/optimizerRuntime.js");

    // 首次加载被拒绝（vitest 会把工厂异常包装成模块加载错误）。
    await expect(runtime._getRuleEngineModulePromise()).rejects.toBeTruthy();
    // 失败必须留下可见日志，而不是静默吞掉。
    expect(warn.mock.calls.some(([line]) => String(line).includes("RULE_ENGINE_LOAD_FAILED"))).toBe(true);

    // 失败后缓存已清空，下一次调用会重新 import 并成功。
    const retry = await runtime._getRuleEngineModulePromise();
    expect(retry.handleRuleEngineOutcome()).toBe("ok");
    expect(loaderState.attempts).toBe(2);
  });
});
