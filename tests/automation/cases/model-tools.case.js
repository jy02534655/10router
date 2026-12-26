// 模型工具模块业务用例：读取聚合、标签写入与回滚。
let originalTags = null;

const cases = [
  {
    id: "model-tools.read",
    name: "GET /api/model-tools 返回模型清单与标签设置",
    run: async (t, expect) => {
      const res = await t.get("/api/model-tools");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.models)).toBe(true);
      expect(res.json?.settings?.modelTags).toBeTypeOf("object");
      originalTags = res.json.settings.modelTags;
    },
  },
  {
    id: "model-tools.validation",
    name: "PATCH /api/model-tools 无可更新字段返回 400",
    run: async (t, expect) => {
      const res = await t.patch("/api/model-tools", {});
      expect(res.status).toBe(400);
    },
  },
  {
    id: "model-tools.update-tags",
    name: "PATCH /api/model-tools 写入推荐/价格标签并回读",
    run: async (t, expect) => {
      expect(originalTags, "依赖 model-tools.read 先执行").toBeTruthy();
      const model = t.name("model").toLowerCase();
      const res = await t.patch("/api/model-tools", {
        autoOptimizer: { modelTags: { [model]: { role: "backup", price: "value" } } },
      });
      expect(res.status).toBe(200);
      expect(res.json?.settings?.modelTags?.[model]).toEqual({ role: "backup", price: "value" });

      const read = await t.get("/api/model-tools");
      expect(read.json.settings.modelTags[model]).toEqual({ role: "backup", price: "value" });
    },
  },
  {
    id: "model-tools.restore",
    name: "恢复模型工具原始标签配置",
    run: async (t, expect) => {
      expect(originalTags, "依赖 model-tools.read 先执行").toBeTruthy();
      const res = await t.patch("/api/model-tools", { autoOptimizer: { modelTags: originalTags } });
      expect(res.status).toBe(200);
      const read = await t.get("/api/model-tools");
      expect(read.json.settings.modelTags).toEqual(originalTags);
    },
  },
];

export default cases;
