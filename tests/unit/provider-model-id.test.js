// 验证自定义节点评估：内部 UUID 映射为公开前缀，历史与清理语义保持明确。
import { describe, expect, it } from "vitest";
import {
  buildProviderNodeLookup,
  normalizeOptimizerAssessments,
  toPublicModelId,
} from "@/lib/optimizer/providerModelId.js";

const AV_UUID = "anthropic-compatible-b8ec73ec-4aab-4eaf-9500-e56fcfed3f98";
const SANDBASE_UUID = "anthropic-compatible-cac79307-adf2-4c78-b7ee-0fe88cdd773a";
const LEGACY_UUID = "anthropic-compatible-1c303a84-ee8c-4a43-b224-b3cb0df06dfa";
const OPENAI_UUID = "openai-compatible-chat-12345678-1234-4abc-8def-1234567890ab";
const EMBEDDING_UUID = "custom-embedding-87654321-4321-4abc-8def-ba0987654321";

const NODES = [
  { id: AV_UUID, prefix: "av", name: "tokenav" },
  { id: SANDBASE_UUID, prefix: "sand", name: "SandBase" },
];

describe("custom provider node model IDs", () => {
  it("maps internal node IDs and preserves the model path, case and slash", () => {
    const lookup = buildProviderNodeLookup(NODES);
    expect(toPublicModelId(`${AV_UUID}/deepseek-v4-pro`, lookup)).toBe("av/deepseek-v4-pro");
    expect(toPublicModelId(`${AV_UUID}/deepseek-v4.1-flash-1214`, lookup)).toBe("av/deepseek-v4.1-flash-1214");
    expect(toPublicModelId(`${OPENAI_UUID}/Provider/Model:Tag`, lookup)).toBe(`${OPENAI_UUID}/Provider/Model:Tag`);
    expect(toPublicModelId(`${OPENAI_UUID.toUpperCase()}/deepseek-ai/DeepSeek-V4.1`, new Map([[OPENAI_UUID, "custom"]]))).toBe("custom/deepseek-ai/DeepSeek-V4.1");
    expect(toPublicModelId(` ${AV_UUID}/deepseek-v4-pro`, lookup)).toBe("av/deepseek-v4-pro");
  });

  it("does not normalize arbitrary, unsupported or malformed lookups", () => {
    const lookup = buildProviderNodeLookup([
      ...NODES,
      null,
      { a: 1 },
      { id: "node-no-prefix", prefix: "  " },
      { id: "  ", prefix: "missing" },
    ]);
    expect(lookup.size).toBe(2);
    expect(toPublicModelId("p/a", lookup)).toBe("p/a");
    expect(toPublicModelId(`${LEGACY_UUID}/deepseek-v4.1-flash-1017`, lookup)).toBe(`${LEGACY_UUID}/deepseek-v4.1-flash-1017`);
    expect(toPublicModelId("av/deepseek-v4-pro", lookup)).toBe("av/deepseek-v4-pro");
    expect(toPublicModelId(`${AV_UUID}-suffix/model`, lookup)).toBe(`${AV_UUID}-suffix/model`);
    expect(toPublicModelId(`prefix-${AV_UUID}/model`, lookup)).toBe(`prefix-${AV_UUID}/model`);
    expect(toPublicModelId(`${AV_UUID}/model`, null)).toBe(`${AV_UUID}/model`);
    expect(toPublicModelId(null, lookup)).toBeNull();
    expect(buildProviderNodeLookup(null).size).toBe(0);
  });

  it("normalizes all supported generated node ID forms without mutating source rows", () => {
    const nodes = [...NODES, { id: OPENAI_UUID, prefix: "work" }, { id: EMBEDDING_UUID, prefix: "embed" }];
    const rows = [
      { model: `${AV_UUID}/deepseek-v4-pro`, capability: "text", assessedAt: "2026-12-24T01:00:00.000Z" },
      { model: `${AV_UUID.toUpperCase()}/deepseek-v4-pro`, capability: "text", assessedAt: "2026-12-24T00:00:00.000Z" },
      { model: `${OPENAI_UUID}/deepseek-ai/DeepSeek-V4.1`, capability: "code", assessedAt: "2026-12-24T00:00:00.000Z" },
      { model: `${EMBEDDING_UUID}/text-embedding-3-small`, capability: "embedding", assessedAt: "2026-12-24T00:00:00.000Z" },
      { model: "av/deepseek-v4-pro", capability: "vision", assessedAt: "2026-12-24T00:00:00.000Z" },
    ];
    const snapshot = structuredClone(rows);
    const result = normalizeOptimizerAssessments(rows, nodes);
    expect(result.map((row) => row.model)).toEqual([
      "av/deepseek-v4-pro",
      "work/deepseek-ai/DeepSeek-V4.1",
      "embed/text-embedding-3-small",
      "av/deepseek-v4-pro",
    ]);
    expect(result[0]).not.toBe(rows[0]);
    expect(result[0]).toMatchObject({ model: "av/deepseek-v4-pro", capability: "text", assessedAt: "2026-12-24T01:00:00.000Z" });
    expect(result[3]).toBe(rows[4]);
    expect(rows).toEqual(snapshot);
  });

  it("folds canonical duplicates within each capability regardless of row order", () => {
    const rows = [
      { model: "av/deepseek-v4-pro", capability: "text", status: "fail", assessedAt: "2026-12-24T00:00:00.000Z", source: "probe" },
      { model: `${AV_UUID}/deepseek-v4-pro`, capability: "text", status: "pass", assessedAt: "2026-12-24T01:00:00.000Z", source: "runtime" },
      { model: "av/deepseek-v4-pro", capability: "text", status: "rate_limited", assessedAt: "2026-12-24T00:30:00.000Z", source: "older" },
      { model: `${AV_UUID}/deepseek-v4-pro`, capability: "vision", status: "fail", assessedAt: "2026-12-23T00:00:00.000Z" },
      { model: "av/deepseek-v4-pro", capability: "vision", status: "pass", assessedAt: "2026-12-24T01:00:00.000Z" },
      { model: `${AV_UUID}/deepseek-v4-pro`, status: "timeout", assessedAt: "2026-12-24T02:00:00.000Z", source: "runtime" },
    ];
    const newestFirst = normalizeOptimizerAssessments(rows, NODES);
    expect(newestFirst.map(({ model, capability = "text", status }) => ({ model, capability, status }))).toEqual([
      { model: "av/deepseek-v4-pro", capability: "text", status: "timeout" },
      { model: "av/deepseek-v4-pro", capability: "vision", status: "pass" },
    ]);
    expect(newestFirst[0].source).toBe("runtime");
    // 使用节点映射时两种输入顺序都选出同一最新结论，与首次到达的展示顺序无关。
    const reversed = normalizeOptimizerAssessments([...rows].reverse(), NODES);
    expect(reversed).toHaveLength(2);
    const reversedText = reversed.find((row) => String(row.capability || "text") === "text");
    expect(reversedText).toMatchObject({ model: "av/deepseek-v4-pro", status: "timeout", source: "runtime" });
    expect(normalizeOptimizerAssessments(rows, null)[0].model).toBe("av/deepseek-v4-pro");
    const history = normalizeOptimizerAssessments(rows, NODES, { fold: false });
    expect(history).toHaveLength(rows.length);
    expect(history[1].model).toBe("av/deepseek-v4-pro");
    expect(history[0]).toBe(rows[0]);
  });

  it("keeps the earlier record on ties or invalid timestamps", () => {
    const invalidThenValid = [
      { model: `${AV_UUID}/deepseek-v4-pro`, status: "fail", assessedAt: "invalid" },
      { model: "av/deepseek-v4-pro", status: "pass", assessedAt: "2026-12-24T01:00:00.000Z" },
    ];
    const valid = normalizeOptimizerAssessments(invalidThenValid, NODES);
    expect(valid).toHaveLength(1);
    expect(valid[0]).toMatchObject({ model: "av/deepseek-v4-pro", status: "pass" });
    const ties = [
      { model: `${AV_UUID}/deepseek-v4-pro`, status: "fail", assessedAt: "invalid" },
      { model: "av/deepseek-v4-pro", status: "timeout" },
    ];
    expect(normalizeOptimizerAssessments(ties, NODES)).toEqual([
      { model: "av/deepseek-v4-pro", status: "fail", assessedAt: "invalid" },
    ]);
  });

  it("drops only stale generated node rows when nodes loaded successfully", () => {
    const rows = [
      { model: `${LEGACY_UUID}/deepseek-v4.1-flash-1017`, assessedAt: "2026-12-24T05:00:00.000Z" },
      { model: `${AV_UUID}/deepseek-v4-pro`, assessedAt: "2026-12-24T00:00:00.000Z" },
      { model: `${LEGACY_UUID}/legacy-without-timestamp`, assessedAt: "" },
      { model: "handwritten/uuid-without-timestamp", assessedAt: "" },
      { model: `${OPENAI_UUID}/stale-model` },
      { model: `${EMBEDDING_UUID}/stale-embedding` },
      { model: "p/a", assessedAt: "2026-12-24T00:00:00.000Z" },
      { model: "av/manual-model", assessedAt: "2026-12-24T00:00:00.000Z" },
      { model: `${AV_UUID}/deepseek-v4-pro`, assessedAt: "2026-12-24T01:00:00.000Z" },
    ];
    expect(normalizeOptimizerAssessments(rows, NODES, { dropOrphanNodes: true }).map((row) => row.model)).toEqual([
      "av/deepseek-v4-pro",
      "handwritten/uuid-without-timestamp",
      "p/a",
      "av/manual-model",
    ]);
    // 未启用清理（历史 run 视图）仅归一化，不丢记录。
    expect(normalizeOptimizerAssessments(rows, NODES, { fold: false, dropOrphanNodes: false })).toHaveLength(rows.length);
    expect(normalizeOptimizerAssessments(rows, NODES, { fold: false, dropOrphanNodes: true }).map((row) => row.model)).toEqual([
      "av/deepseek-v4-pro",
      "handwritten/uuid-without-timestamp",
      "p/a",
      "av/manual-model",
      "av/deepseek-v4-pro",
    ]);
    // 节点读取失败时既不推断映射也不清理任何生成式 UUID。
    expect(normalizeOptimizerAssessments(rows, null, { dropOrphanNodes: true }).some((row) => row.model.startsWith(LEGACY_UUID))).toBe(true);
    expect(normalizeOptimizerAssessments(rows, null, { dropOrphanNodes: true }).some((row) => row.model.includes("stale-model"))).toBe(true);
    // 成功读取空节点列表表示所有生成式节点都已删除，手写 ID 仍保留。
    expect(normalizeOptimizerAssessments(rows, [], { dropOrphanNodes: true }).map((row) => row.model)).toEqual([
      "handwritten/uuid-without-timestamp",
      "p/a",
      "av/manual-model",
    ]);
  });

  it("handles read-side failures without deleting generated or malformed rows", () => {
    expect(normalizeOptimizerAssessments(null, NODES)).toEqual([]);
    expect(normalizeOptimizerAssessments({ length: 1, 0: {} }, NODES)).toEqual([]);
    const rows = [null, 42, "text", {}, { model: null }, { model: 42 }, { model: `${LEGACY_UUID}/x` }, { model: { nested: true } }];
    const result = normalizeOptimizerAssessments(rows, NODES, { fold: false, dropOrphanNodes: true });
    expect(result).toHaveLength(4);
    expect(result[0]).toEqual({});
    expect(result[1].model).toBeNull();
    expect(result[2].model).toBe(42);
    expect(result[3]).toEqual(rows[7]);
    expect(normalizeOptimizerAssessments([{ model: `${AV_UUID}/x` }, { model: "av/x" }], "metadata", { dropOrphanNodes: true })).toHaveLength(2);
  });
});
