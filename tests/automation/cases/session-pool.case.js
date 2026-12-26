const cases = [
  {
    id: "session-pool.list",
    name: "GET /api/cookie-sites 返回站点与槽位账号（不泄露 Cookie）",
    run: async (t, expect) => {
      const res = await t.get("/api/cookie-sites");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.sites)).toBe(true);
      expect(res.json.sites.length).toBeGreaterThan(0);

      for (const site of res.json.sites) {
        expect(site).toHaveProperty("id");
        expect(site).toHaveProperty("name");
        expect(site.slots).toBeGreaterThan(0);
        expect(site.accounts.length).toBeLessThanOrEqual(site.slots);
        expect(Array.isArray(site.accounts)).toBe(true);
      }

      // 会话池只回账号标识，绝不回 Cookie 原文。
      expect(JSON.stringify(res.json)).not.toMatch(/cookie"\s*:/i);
    },
  },
];

export default cases;
