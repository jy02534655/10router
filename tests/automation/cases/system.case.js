const cases = [
  {
    id: "system.health",
    name: "GET /api/health 返回驱动与存活状态",
    run: async (t, expect) => {
      const res = await t.get("/api/health");
      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(res.json).toHaveProperty("driver");
      expect(res.headers["access-control-allow-origin"]).toBe("*");
    },
  },
  {
    id: "system.version",
    name: "GET /api/version 返回当前版本与更新标记",
    run: async (t, expect) => {
      const res = await t.get("/api/version");
      expect(res.status).toBe(200);
      expect(typeof res.json?.currentVersion).toBe("string");
      expect(typeof res.json?.hasUpdate).toBe("boolean");
    },
  },
  {
    id: "system.models",
    name: "GET /api/models 返回非空模型清单",
    run: async (t, expect) => {
      const res = await t.get("/api/models");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.models)).toBe(true);
      expect(res.json.models.length).toBeGreaterThan(0);
      expect(res.json.models[0]).toHaveProperty("fullModel");
      expect(res.json.models[0]).toHaveProperty("caps");
    },
  },
  {
    id: "system.init",
    name: "GET /api/init 返回初始化确认文本",
    run: async (t, expect) => {
      const res = await t.get("/api/init");
      expect(res.status).toBe(200);
      expect(res.text).toContain("Initialized");
    },
  },
];

export default cases;
