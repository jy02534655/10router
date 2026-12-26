// 控制台日志模块业务用例：日志接口必须稳定返回数组（页面依赖它轮询）。
const cases = [
  {
    id: "console-log.list",
    name: "GET /api/usage/logs 返回日志数组",
    run: async (t, expect) => {
      const res = await t.get("/api/usage/logs");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json)).toBe(true);
    },
  },
  {
    id: "console-log.request-logs",
    name: "GET /api/usage/request-logs 返回请求日志数组",
    run: async (t, expect) => {
      const res = await t.get("/api/usage/request-logs");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json)).toBe(true);
    },
  },
];

export default cases;
