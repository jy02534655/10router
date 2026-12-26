// 组合模块业务用例：创建/重名校验/更新/删除。
let combo = null;

const cases = [
  {
    id: "combos.list",
    name: "GET /api/combos 返回 combos 数组",
    run: async (t, expect) => {
      const res = await t.get("/api/combos");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.combos)).toBe(true);
    },
  },
  {
    id: "combos.validation",
    name: "POST /api/combos 拒绝缺失名称与非法字符",
    run: async (t, expect) => {
      const missing = await t.post("/api/combos", { models: [] });
      expect(missing.status).toBe(400);

      const invalid = await t.post("/api/combos", { name: "bad name!", models: [] });
      expect(invalid.status).toBe(400);
    },
  },
  {
    id: "combos.create",
    name: "POST /api/combos 创建组合并返回模型列表",
    run: async (t, expect) => {
      const res = await t.post("/api/combos", {
        name: t.name("combo"),
        models: ["openai/gpt-4o-mini", "openai/gpt-4o"],
      });
      expect(res.status).toBe(201);
      expect(res.json?.id).toBeTruthy();
      expect(res.json?.models).toEqual(["openai/gpt-4o-mini", "openai/gpt-4o"]);
      combo = res.json;
      t.track("combo", combo.id);
    },
  },
  {
    id: "combos.duplicate",
    name: "POST /api/combos 重名返回 400",
    run: async (t, expect) => {
      expect(combo, "依赖 combos.create 先执行").toBeTruthy();
      const res = await t.post("/api/combos", { name: combo.name, models: [] });
      expect(res.status).toBe(400);
    },
  },
  {
    id: "combos.update",
    name: "PUT /api/combos/:id 更新模型顺序并可回读",
    run: async (t, expect) => {
      expect(combo, "依赖 combos.create 先执行").toBeTruthy();
      const res = await t.put(`/api/combos/${combo.id}`, { models: ["openai/gpt-4o"] });
      expect(res.status).toBe(200);
      expect(res.json?.models).toEqual(["openai/gpt-4o"]);

      const read = await t.get(`/api/combos/${combo.id}`);
      expect(read.status).toBe(200);
      expect(read.json?.models).toEqual(["openai/gpt-4o"]);
    },
  },
  {
    id: "combos.delete",
    name: "DELETE /api/combos/:id 删除后不可再读",
    run: async (t, expect) => {
      expect(combo, "依赖 combos.create 先执行").toBeTruthy();
      const res = await t.del(`/api/combos/${combo.id}`);
      expect(res.status).toBe(200);
      expect(res.json?.success).toBe(true);

      const read = await t.get(`/api/combos/${combo.id}`);
      expect(read.status).toBe(404);
      combo = null;
    },
  },
];

export default cases;
