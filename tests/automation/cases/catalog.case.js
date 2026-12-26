// 目录类模块（公告 / Ollama 标签 / 价格）业务用例。
let pricingProvider = null;
let pricingModel = null;

const cases = [
  {
    id: "catalog.announcements",
    name: "GET /api/announcements 返回公告条目与缓存头",
    run: async (t, expect) => {
      const res = await t.get("/api/announcements");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.items)).toBe(true);
      expect(res.json.items.length).toBeGreaterThan(0);
      expect(res.headers["cache-control"] || "").toContain("max-age=60");
    },
  },
  {
    id: "catalog.tags",
    name: "GET /api/tags 返回 Ollama 模型标签",
    run: async (t, expect) => {
      const res = await t.get("/api/tags");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.models)).toBe(true);
      expect(res.json.models.length).toBeGreaterThan(0);
      expect(res.json.models[0]).toHaveProperty("name");
    },
  },
  {
    id: "catalog.pricing-validation",
    name: "PATCH /api/pricing 非法字段/负数返回 400",
    run: async (t, expect) => {
      const badField = await t.patch("/api/pricing", { openai: { "gpt-test": { nope: 1 } } });
      expect(badField.status).toBe(400);

      const negative = await t.patch("/api/pricing", { openai: { "gpt-test": { input: -1 } } });
      expect(negative.status).toBe(400);
    },
  },
  {
    id: "catalog.pricing-write",
    name: "PATCH /api/pricing 写入模型价格并回读",
    run: async (t, expect) => {
      pricingProvider = t.name("pricing-provider");
      pricingModel = "auto-model";
      const res = await t.patch("/api/pricing", {
        [pricingProvider]: { [pricingModel]: { input: 1.5, output: 2.5 } },
      });
      expect(res.status).toBe(200);
      expect(res.json?.[pricingProvider]?.[pricingModel]?.input).toBe(1.5);

      const read = await t.get("/api/pricing");
      expect(read.json[pricingProvider][pricingModel].output).toBe(2.5);
    },
  },
  {
    id: "catalog.pricing-reset",
    name: "DELETE /api/pricing 重置指定模型价格",
    run: async (t, expect) => {
      expect(pricingProvider, "依赖 catalog.pricing-write 先执行").toBeTruthy();
      const res = await t.del(`/api/pricing?provider=${encodeURIComponent(pricingProvider)}&model=${encodeURIComponent(pricingModel)}`);
      expect(res.status).toBe(200);
      expect(res.json?.[pricingProvider]?.[pricingModel]).toBeUndefined();
    },
  },
];

export default cases;
