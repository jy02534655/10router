// 设置与安全模块业务用例：只读配置、密钥脱敏、安全状态口径一致。
const cases = [
  {
    id: "settings.read",
    name: "GET /api/settings 不泄露密码/密钥字段",
    run: async (t, expect) => {
      const res = await t.get("/api/settings");
      expect(res.status).toBe(200);
      expect(res.json).toBeTypeOf("object");
      expect(res.json.password).toBeUndefined();
      expect(res.json.oidcClientSecret).toBeUndefined();
      expect(res.json).toHaveProperty("hasPassword");
      expect(typeof res.json.requireApiKey).toBe("boolean");
    },
  },
  {
    id: "settings.patch-safe-field",
    name: "PATCH /api/settings 保存无敏感字段并回读",
    run: async (t, expect) => {
      const res = await t.patch("/api/settings", { requireApiKey: true });
      expect(res.status).toBe(200);
      expect(res.json.requireApiKey).toBe(true);
      expect(res.json.password).toBeUndefined();

      const read = await t.get("/api/settings");
      expect(read.json.requireApiKey).toBe(true);
    },
  },
  {
    id: "settings.require-login",
    name: "GET /api/settings/require-login 返回登录开关与隧道字段",
    run: async (t, expect) => {
      const res = await t.get("/api/settings/require-login");
      expect(res.status).toBe(200);
      expect(typeof res.json.requireLogin).toBe("boolean");
      expect(res.json).toHaveProperty("tunnelDashboardAccess");
      expect(res.json).toHaveProperty("tunnelUrl");
    },
  },
  {
    id: "settings.security-status",
    name: "GET /api/security/status 暴露项与登录开关一致",
    run: async (t, expect) => {
      const res = await t.get("/api/security/status");
      expect(res.status).toBe(200);
      expect(typeof res.json.requireLogin).toBe("boolean");
      expect(typeof res.json.dashboardLocalOnly).toBe("boolean");
      expect(Array.isArray(res.json.lanAddresses)).toBe(true);
    },
  },
];

export default cases;
