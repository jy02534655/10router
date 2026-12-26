// 用量统计模块业务用例：写入一条用量后，统计/日志接口应能读到。
const PROMPT_TOKENS = 120;
const COMPLETION_TOKENS = 30;

const cases = [
  {
    id: "usage.read",
    name: "GET /api/usage/dashboard、history、logs 返回稳定结构",
    run: async (t, expect) => {
      const dashboard = await t.get("/api/usage/dashboard");
      expect(dashboard.status).toBe(200);
      expect(dashboard.json?.lifetime).toBeTypeOf("object");
      expect(Array.isArray(dashboard.json?.daily)).toBe(true);

      const history = await t.get("/api/usage/history");
      expect(history.status).toBe(200);
      expect(history.json?.totalRequests).toBeTypeOf("number");

      const logs = await t.get("/api/usage/logs");
      expect(logs.status).toBe(200);
      expect(Array.isArray(logs.json)).toBe(true);
    },
  },
  {
    id: "usage.record",
    name: "写入用量记录后统计与日志同步增长",
    run: async (t, expect) => {
      const before = await t.get("/api/usage/history");
      const beforeRequests = before.json.totalRequests || 0;

      const endpoint = `/auto-test/${t.runTag}/chat`;
      await t.db.saveRequestUsage({
        provider: t.name("provider"),
        model: t.name("model"),
        connectionId: t.name("conn"),
        endpoint,
        tokens: { prompt_tokens: PROMPT_TOKENS, completion_tokens: COMPLETION_TOKENS },
        status: "ok",
        usageKey: `${t.runTag}-usage-1`,
      });

      const after = await t.get("/api/usage/history");
      expect(after.json.totalRequests).toBeGreaterThanOrEqual(beforeRequests + 1);
      expect(after.json.totalPromptTokens).toBeGreaterThanOrEqual(PROMPT_TOKENS);

      const dashboard = await t.get("/api/usage/dashboard");
      expect(dashboard.json.lifetime.totalRequests).toBeGreaterThanOrEqual(1);

      const logs = await t.get("/api/usage/logs");
      expect(logs.json.length).toBeGreaterThan(0);
    },
  },
  {
    id: "usage.request-logs",
    name: "GET /api/usage/request-logs 返回数组",
    run: async (t, expect) => {
      const res = await t.get("/api/usage/request-logs");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json)).toBe(true);
    },
  },
];

export default cases;
