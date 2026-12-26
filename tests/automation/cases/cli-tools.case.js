// CLI 工具模块业务用例：批量状态接口是页面首屏数据源，必须稳定返回。
const cases = [
  {
    id: "cli-tools.all-statuses",
    name: "GET /api/cli-tools/all-statuses 返回各工具状态映射",
    run: async (t, expect) => {
      const res = await t.get("/api/cli-tools/all-statuses");
      expect(res.status).toBe(200);
      expect(res.json).toBeTypeOf("object");
      expect(res.json).toHaveProperty("claude");
      expect(res.json).toHaveProperty("codex");
      for (const value of Object.values(res.json)) {
        expect(value === null || typeof value === "object").toBe(true);
      }
    },
  },
  {
    id: "cli-tools.claude-settings",
    name: "GET /api/cli-tools/claude-settings 返回安装状态",
    run: async (t, expect) => {
      const res = await t.get("/api/cli-tools/claude-settings");
      expect(res.status).toBe(200);
      expect(typeof res.json?.installed).toBe("boolean");
      expect(res.json).toHaveProperty("settings");
    },
  },
];

export default cases;
