// 验证可达性探针补卡兜底的目录/来源索引与补卡判定。
import { describe, expect, it } from "vitest";
import { buildModelCatalogSet, buildProviderSourceSet, isSupplementableAssessment } from "../../src/lib/optimizer/providerCatalogFilter.js";

describe("providerCatalogFilter helpers", () => {
  it("buildModelCatalogSet 收集目录模型 ID 与供应商前缀", () => {
    const catalog = buildModelCatalogSet([
      { id: "mcode/M3", provider: "mcode" },
      { id: "qd/qmodel_latest", provider: "qd" },
      { id: "sand/gpt-4o", owned_by: "sand" },
    ]);
    expect(catalog.ids.has("mcode/m3")).toBe(true);
    expect(catalog.ids.has("qd/qmodel_latest")).toBe(true);
    expect(catalog.providers.has("mcode")).toBe(true);
    expect(catalog.providers.has("qd")).toBe(true);
    expect(catalog.providers.has("sand")).toBe(true);
  });

  it("buildModelCatalogSet 容忍空值与非法项", () => {
    const empty = buildModelCatalogSet(null);
    expect(empty.ids.size).toBe(0);
    expect(empty.providers.size).toBe(0);
    const partial = buildModelCatalogSet([{ id: "p/a" }, null, { provider: "q" }]);
    expect(partial.ids.has("p/a")).toBe(true);
    expect(partial.providers.has("q")).toBe(true);
  });

  it("buildProviderSourceSet 同时收录配置 id 与目录别名", () => {
    const set = buildProviderSourceSet(
      [{ provider: "minimax-code" }, { provider: "qoder" }, { provider: "qoder-cn" }],
      { sand: "SandBase", av: "Sand-TokenAV" },
    );
    expect(set.has("minimax-code")).toBe(true);
    expect(set.has("mcode")).toBe(true); // minimax-code 的目录别名。
    expect(set.has("qoder")).toBe(true);
    expect(set.has("qd")).toBe(true); // qoder 的目录别名。
    expect(set.has("qoder-cn")).toBe(true);
    expect(set.has("qdc")).toBe(true); // qoder-cn 的目录别名。
    expect(set.has("sand")).toBe(true);
    expect(set.has("av")).toBe(true);
  });

  it("buildProviderSourceSet 容忍空输入", () => {
    expect(buildProviderSourceSet(null, null).size).toBe(0);
  });

  it("isSupplementableAssessment 目录内模型直接补卡", () => {
    const catalog = buildModelCatalogSet([{ id: "p/a", provider: "p" }]);
    const sources = buildProviderSourceSet([], {});
    expect(isSupplementableAssessment("p/a", catalog, sources)).toBe(true);
  });

  it("isSupplementableAssessment 供应商在目录中时补卡（评估-only 历史模型）", () => {
    const catalog = buildModelCatalogSet([{ id: "p/a", provider: "p" }]);
    const sources = buildProviderSourceSet([], {});
    expect(isSupplementableAssessment("p/b", catalog, sources)).toBe(true);
  });

  it("isSupplementableAssessment 已配置供应商按别名匹配补卡", () => {
    const catalog = buildModelCatalogSet([]);
    // 配置列表用注册表 id，评估键用别名。
    const sources = buildProviderSourceSet([{ provider: "minimax-code" }], {});
    expect(isSupplementableAssessment("mcode/M4", catalog, sources)).toBe(true);
    expect(isSupplementableAssessment("minimax-code/M4", catalog, sources)).toBe(true);
  });

  it("isSupplementableAssessment 自定义节点前缀在 providerNames 中时补卡", () => {
    const catalog = buildModelCatalogSet([]);
    const sources = buildProviderSourceSet([], { sand: "SandBase" });
    expect(isSupplementableAssessment("sand/some-model", catalog, sources)).toBe(true);
  });

  it("isSupplementableAssessment 过滤已整体移除供应商（teleagent/teleai）", () => {
    const catalog = buildModelCatalogSet([]);
    const sources = buildProviderSourceSet([], {});
    expect(isSupplementableAssessment("teleagent/gpt-4o", catalog, sources)).toBe(false);
    expect(isSupplementableAssessment("teleai/claude", catalog, sources)).toBe(false);
  });

  it("isSupplementableAssessment 过滤无目录无连接的孤立供应商（loomy/big/mc）", () => {
    const catalog = buildModelCatalogSet([
      { id: "mcode/M3", provider: "mcode" },
      { id: "qd/qmodel_latest", provider: "qd" },
    ]);
    const sources = buildProviderSourceSet([{ provider: "minimax-code" }, { provider: "qoder" }], {});
    expect(isSupplementableAssessment("loomy/DeepSeek-V4.1-Flash", catalog, sources)).toBe(false);
    expect(isSupplementableAssessment("big/glm-4-flash", catalog, sources)).toBe(false);
    expect(isSupplementableAssessment("mc/deepseek-v4.1-flash", catalog, sources)).toBe(false);
  });

  it("isSupplementableAssessment 容忍非法输入", () => {
    expect(isSupplementableAssessment(null, null, new Set())).toBe(false);
    expect(isSupplementableAssessment("", { ids: new Set(), providers: new Set() }, new Set())).toBe(false);
    expect(isSupplementableAssessment("p/a", null, new Set())).toBe(false);
    expect(isSupplementableAssessment("p/a", { ids: new Set(), providers: new Set() }, null)).toBe(false);
  });
});
