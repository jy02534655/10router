// 智能路由模块业务用例：聚合读取、配置写入、输入校验、配置回滚。
let originalSettings = null;
let combo = null;

const cases = [
  {
    id: "optimizer.read",
    name: "GET /api/optimizer 返回设置、轮换策略与模型清单",
    run: async (t, expect) => {
      const res = await t.get("/api/optimizer");
      expect(res.status).toBe(200);
      expect(res.json?.settings).toBeTypeOf("object");
      expect(Array.isArray(res.json?.models)).toBe(true);
      expect(res.json?.comboRotation?.comboStrategy).toBeTypeOf("string");
      originalSettings = res.json.settings;
    },
  },
  {
    id: "optimizer.validation",
    name: "PATCH /api/optimizer 缺少 autoOptimizer 返回 400",
    run: async (t, expect) => {
      const res = await t.patch("/api/optimizer", {});
      expect(res.status).toBe(400);
    },
  },
  {
    id: "optimizer.update-combo-scope",
    name: "PATCH /api/optimizer 更新授权组合并在 GET 中回读",
    run: async (t, expect) => {
      expect(originalSettings, "依赖 optimizer.read 先执行").toBeTruthy();
      const created = await t.post("/api/combos", { name: t.name("opt-combo"), models: ["openai/gpt-4o-mini"] });
      expect(created.status).toBe(201);
      combo = created.json;
      t.track("combo", combo.id);

      const res = await t.patch("/api/optimizer", {
        autoOptimizer: { ...originalSettings, comboNames: [combo.name] },
      });
      expect(res.status).toBe(200);
      expect(res.json?.settings?.comboNames).toContain(combo.name);

      const read = await t.get("/api/optimizer");
      expect(read.json.settings.comboNames).toContain(combo.name);
    },
  },
  {
    id: "optimizer.restore",
    name: "恢复智能路由原始配置并删除临时组合",
    run: async (t, expect) => {
      expect(originalSettings, "依赖 optimizer.read 先执行").toBeTruthy();
      const res = await t.patch("/api/optimizer", {
        autoOptimizer: { ...originalSettings, comboNames: originalSettings.comboNames || [] },
      });
      expect(res.status).toBe(200);

      if (combo) {
        const deleted = await t.del(`/api/combos/${combo.id}`);
        expect(deleted.status).toBe(200);
        combo = null;
      }
    },
  },
];

export default cases;
