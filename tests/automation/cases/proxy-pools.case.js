// 代理池模块业务用例：创建/校验/删除。
let pool = null;

const cases = [
  {
    id: "proxy-pools.list",
    name: "GET /api/proxy-pools 返回 proxyPools 数组",
    run: async (t, expect) => {
      const res = await t.get("/api/proxy-pools");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.proxyPools)).toBe(true);
    },
  },
  {
    id: "proxy-pools.validation",
    name: "POST /api/proxy-pools 拒绝缺失名称与非法 URL",
    run: async (t, expect) => {
      const missingName = await t.post("/api/proxy-pools", { proxyUrl: "http://127.0.0.1:9" });
      expect(missingName.status).toBe(400);

      const badUrl = await t.post("/api/proxy-pools", { name: t.name("pool"), proxyUrl: "javascript:alert(1)" });
      expect(badUrl.status).toBe(400);
    },
  },
  {
    id: "proxy-pools.create",
    name: "POST /api/proxy-pools 创建代理池",
    run: async (t, expect) => {
      const res = await t.post("/api/proxy-pools", {
        name: t.name("pool"),
        proxyUrl: "http://127.0.0.1:9",
        type: "http",
      });
      expect(res.status).toBe(201);
      expect(res.json?.proxyPool?.id).toBeTruthy();
      pool = res.json.proxyPool;
      t.track("proxyPool", pool.id);
    },
  },
  {
    id: "proxy-pools.read",
    name: "GET /api/proxy-pools 能看到新建代理池",
    run: async (t, expect) => {
      expect(pool, "依赖 proxy-pools.create 先执行").toBeTruthy();
      const res = await t.get("/api/proxy-pools");
      expect(res.json.proxyPools.some((p) => p.id === pool.id)).toBe(true);
    },
  },
  {
    id: "proxy-pools.delete",
    name: "DELETE /api/proxy-pools/:id 删除后不可再读",
    run: async (t, expect) => {
      expect(pool, "依赖 proxy-pools.create 先执行").toBeTruthy();
      const res = await t.del(`/api/proxy-pools/${pool.id}`);
      expect(res.status).toBe(200);

      const read = await t.get(`/api/proxy-pools/${pool.id}`);
      expect(read.status).toBe(404);
      pool = null;
    },
  },
];

export default cases;
