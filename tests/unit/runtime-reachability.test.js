// 覆盖实际使用路径的可达性标记：失败分类、节流写入、成功恢复。
import { beforeEach, describe, expect, it, vi } from "vitest";

// 数据库写入与查询替身。
const dbMocks = vi.hoisted(() => ({
  createOptimizerAssessment: vi.fn(async (row) => row),
  getLatestOptimizerAssessments: vi.fn(async () => []),
  getProviderNodes: vi.fn(async () => []),
}));

// mock 数据库出口，避免测试触碰真实 SQLite。
vi.mock("@/lib/db/index.js", () => ({
  createOptimizerAssessment: dbMocks.createOptimizerAssessment,
  getLatestOptimizerAssessments: dbMocks.getLatestOptimizerAssessments,
  getProviderNodes: dbMocks.getProviderNodes,
}));

// 在 mock 之后导入被测模块。
import { classifyRuntimeFailure, recordRuntimeFailure, recordRuntimeSuccess, resetRuntimeReachabilityState } from "@/lib/optimizer/runtimeReachability.js";

// 每个用例前清空 mock 与模块缓存。
beforeEach(() => {
  // 清空调用记录。
  dbMocks.createOptimizerAssessment.mockClear();
  // 清空最新评估返回。
  dbMocks.getLatestOptimizerAssessments.mockReset();
  // 默认没有历史评估。
  dbMocks.getLatestOptimizerAssessments.mockResolvedValue([]);
  dbMocks.getProviderNodes.mockReset();
  dbMocks.getProviderNodes.mockResolvedValue([]);
  // 重置节流与缓存。
  resetRuntimeReachabilityState();
  dbMocks.createOptimizerAssessment.mockClear();
});

describe("classifyRuntimeFailure", () => {
  it("429 与限流文本映射为 rate_limited", () => {
    // 429 状态码。
    expect(classifyRuntimeFailure({ status: 429 })).toEqual({ status: "rate_limited", errorCategory: "rate_limited" });
    // 文本匹配。
    expect(classifyRuntimeFailure({ status: 500, errorText: "Rate limit exceeded" })).toEqual({ status: "rate_limited", errorCategory: "rate_limited" });
  });

  it("401/403 与封禁文本映射为 fail/forbidden", () => {
    // 403 状态码。
    expect(classifyRuntimeFailure({ status: 403 })).toEqual({ status: "fail", errorCategory: "forbidden" });
    // 文本匹配账号封禁。
    expect(classifyRuntimeFailure({ status: 400, errorText: "account has been suspended" })).toEqual({ status: "fail", errorCategory: "forbidden" });
  });

  it("404、超时、5xx 与传输错误分别映射", () => {
    // 模型不存在。
    expect(classifyRuntimeFailure({ status: 404 })).toEqual({ status: "fail", errorCategory: "model_not_found" });
    // 超时文本。
    expect(classifyRuntimeFailure({ status: 504 })).toEqual({ status: "timeout", errorCategory: "timeout" });
    // 服务端错误。
    expect(classifyRuntimeFailure({ status: 500 })).toEqual({ status: "fail", errorCategory: "server_error" });
    // 传输错误。
    expect(classifyRuntimeFailure({ transport: true })).toEqual({ status: "fail", errorCategory: "transport" });
  });

  it("普通 400 不标记模型不可用", () => {
    // 400 通常是请求本身错误。
    expect(classifyRuntimeFailure({ status: 400, errorText: "invalid parameter" })).toBeNull();
  });
});

describe("recordRuntimeFailure / recordRuntimeSuccess", () => {
  it("失败按节流写入 runtime 评估", () => {
    // 首次失败写入。
    const first = recordRuntimeFailure({ model: "p/a", status: 429, nowMs: 1000 });
    // 返回写入 Promise。
    expect(first).toBeTruthy();
    // 写入字段符合预期。
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    const row = dbMocks.createOptimizerAssessment.mock.calls[0][0];
    expect(row).toMatchObject({ model: "p/a", capability: "text", status: "rate_limited", evidenceSource: "runtime", errorCategory: "rate_limited" });
    // 节流窗口内相同失败不重复写库。
    expect(recordRuntimeFailure({ model: "p/a", status: 429, nowMs: 2000 })).toBeNull();
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    // 超过节流窗口后允许再次写库。
    expect(recordRuntimeFailure({ model: "p/a", status: 429, nowMs: 40000 })).toBeTruthy();
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(2);
  });

  it("最近结论非 pass 时成功写入 pass 用于恢复", async () => {
    // 模拟历史评估为 rate_limited。
    dbMocks.getLatestOptimizerAssessments.mockResolvedValue([{ model: "p/a", capability: "text", status: "rate_limited" }]);
    // 记录成功。
    await recordRuntimeSuccess({ model: "p/a", nowMs: 5000 });
    // 写入 pass 评估。
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    expect(dbMocks.createOptimizerAssessment.mock.calls[0][0]).toMatchObject({ model: "p/a", status: "pass", evidenceSource: "runtime" });
    // 缓存已更新为 pass，再次成功不重复写库。
    await recordRuntimeSuccess({ model: "p/a", nowMs: 6000 });
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
  });
});

const AV_UUID = "anthropic-compatible-b8ec73ec-4aab-4eaf-9500-e56fcfed3f98";
const LEGACY_UUID = "anthropic-compatible-1c303a84-ee8c-4a43-b224-b3cb0df06dfa";
const NODE = { id: AV_UUID, prefix: "av", name: "tokenav" };

describe("runtime reachability public model IDs", () => {
  it("writes internal success and failure to the same public model key", async () => {
    dbMocks.getProviderNodes.mockResolvedValue([NODE]);
    dbMocks.getLatestOptimizerAssessments.mockResolvedValue([
      { model: `${AV_UUID}/deepseek-v4-pro`, capability: "text", status: "pass" },
      { model: "av/deepseek-v4.1-flash-1214", capability: "text", status: "rate_limited" },
    ]);
    // 先刷新节点映射并读取折叠后的公开键状态。
    await recordRuntimeSuccess({ model: `${AV_UUID}/deepseek-v4-pro`, nowMs: 1000 });
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(0);
    await recordRuntimeSuccess({ model: `${AV_UUID}/deepseek-v4.1-flash-1214`, latencyMs: 2388, nowMs: 2000 });
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    expect(dbMocks.createOptimizerAssessment.mock.calls[0][0]).toMatchObject({
      model: "av/deepseek-v4.1-flash-1214", capability: "text", status: "pass", latencyMs: 2388,
      evidenceSource: "runtime", evidence: { source: "usage", recovered: true },
    });
    expect(recordRuntimeFailure({ model: `${AV_UUID}/other`, status: 429, nowMs: 3000 })).toBeTruthy();
    expect(dbMocks.createOptimizerAssessment.mock.calls[1][0]).toMatchObject({ model: "av/other", status: "rate_limited" });
    expect(recordRuntimeFailure({ model: "av/other", status: 429, nowMs: 4000 })).toBeNull();
    // 失败后的首次成功写入 pass 用于恢复，再次成功才复用已恢复的缓存。
    await recordRuntimeSuccess({ model: "av/other", nowMs: 5000 });
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(3);
    expect(dbMocks.createOptimizerAssessment.mock.calls[2][0]).toMatchObject({ model: "av/other", status: "pass", evidence: { source: "usage", recovered: true } });
    await recordRuntimeSuccess({ model: "av/other", nowMs: 9000 });
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(3);
  });

  it("keeps a fail in a different capability from treating text as pass", async () => {
    dbMocks.getProviderNodes.mockResolvedValue([NODE]);
    dbMocks.getLatestOptimizerAssessments.mockResolvedValue([
      { model: "av/deepseek-v4-pro", capability: "vision", status: "pass" },
      { model: `${AV_UUID}/deepseek-v4-pro`, capability: "text", status: "fail", assessedAt: "2026-12-24T00:00:00.000Z" },
    ]);
    await recordRuntimeSuccess({ model: `${AV_UUID}/deepseek-v4-pro`, nowMs: 5000 });
    expect(dbMocks.createOptimizerAssessment).toHaveBeenCalledTimes(1);
    expect(dbMocks.createOptimizerAssessment.mock.calls[0][0].model).toBe("av/deepseek-v4-pro");
  });

  it("retains raw keys and rows if node lookup fails", async () => {
    dbMocks.getProviderNodes.mockRejectedValue(new Error("SQLITE_BUSY"));
    dbMocks.getLatestOptimizerAssessments.mockResolvedValue([
      { model: `${LEGACY_UUID}/legacy`, status: "fail", assessedAt: "2026-12-24T00:00:00.000Z" },
      { model: `${AV_UUID}/deepseek-v4-pro`, status: "rate_limited" },
    ]);
    await recordRuntimeSuccess({ model: `${AV_UUID}/deepseek-v4-pro`, nowMs: 5000 });
    expect(dbMocks.createOptimizerAssessment.mock.calls[0][0].model).toBe(`${AV_UUID}/deepseek-v4-pro`);
    expect(recordRuntimeFailure({ model: `${AV_UUID}/deepseek-v4-pro`, status: 429, nowMs: 6000 })).toBeTruthy();
    expect(dbMocks.createOptimizerAssessment.mock.calls[1][0].model).toBe(`${AV_UUID}/deepseek-v4-pro`);
  });

  it("ignores a node read completing after reset until the next lookup", async () => {
    let resolveNodes;
    dbMocks.getProviderNodes.mockReturnValueOnce(new Promise((resolve) => { resolveNodes = resolve; }));
    expect(recordRuntimeFailure({ model: `${AV_UUID}/deepseek-v4-pro`, status: 429, nowMs: 1000 })).toBeTruthy();
    resetRuntimeReachabilityState();
    resolveNodes([NODE]);
    await vi.waitFor(() => expect(dbMocks.getProviderNodes).toHaveBeenCalledTimes(1));
    // Reset 后的写入仍是同步返回且不依赖已孤立的旧查询。
    expect(recordRuntimeFailure({ model: `${AV_UUID}/next`, status: 429, nowMs: 2000 })).toBeTruthy();
    expect(dbMocks.createOptimizerAssessment.mock.calls.at(-1)[0].model).toBe(`${AV_UUID}/next`);
    await vi.waitFor(() => expect(dbMocks.getProviderNodes).toHaveBeenCalledTimes(2));
  });

  it("rejects empty model input and leaves unknown successful models unknown", async () => {
    expect(recordRuntimeFailure({ model: "   ", status: 429 })).toBeNull();
    expect(recordRuntimeFailure({ status: 429 })).toBeNull();
    expect(await recordRuntimeSuccess({ model: "" })).toBeNull();
    await recordRuntimeSuccess({ model: "av/unknown", nowMs: 5000 });
    expect(dbMocks.createOptimizerAssessment).not.toHaveBeenCalled();
  });
});
