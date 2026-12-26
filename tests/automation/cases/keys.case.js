// API Key 模块业务用例：CRUD、输入校验、用量限额字段。
let created = null;

const cases = [
  {
    id: "keys.list",
    name: "GET /api/keys 返回 keys 数组与端点摘要字段",
    run: async (t, expect) => {
      const res = await t.get("/api/keys");
      expect(res.status).toBe(200);
      expect(Array.isArray(res.json?.keys)).toBe(true);
      expect(res.json).toHaveProperty("keylessDigest");
    },
  },
  {
    id: "keys.validation",
    name: "POST /api/keys 缺少名称/非法限额返回 400",
    run: async (t, expect) => {
      const missingName = await t.post("/api/keys", {});
      expect(missingName.status).toBe(400);

      const badLimit = await t.post("/api/keys", { name: t.name("bad-limit"), dailyTokenLimit: -5 });
      expect(badLimit.status).toBe(400);
    },
  },
  {
    id: "keys.create",
    name: "POST /api/keys 创建密钥并返回 sk- 前缀",
    run: async (t, expect) => {
      const res = await t.post("/api/keys", { name: t.name("key"), dailyTokenLimit: 1000 });
      expect(res.status).toBe(201);
      expect(res.json?.id).toBeTruthy();
      expect(res.json?.key?.startsWith("sk-")).toBe(true);
      expect(res.json?.dailyTokenLimit).toBe(1000);
      created = res.json;
      t.track("apiKey", res.json.id);
    },
  },
  {
    id: "keys.read",
    name: "GET /api/keys 能看到新建密钥及其限额",
    run: async (t, expect) => {
      expect(created, "依赖 keys.create 先执行").toBeTruthy();
      const res = await t.get("/api/keys");
      const found = res.json.keys.find((k) => k.id === created.id);
      expect(found).toBeTruthy();
      expect(found.name).toBe(t.name("key"));
      expect(found.dailyTokenLimit).toBe(1000);
    },
  },
  {
    id: "keys.update",
    name: "PUT /api/keys/:id 只更新传入字段",
    run: async (t, expect) => {
      expect(created, "依赖 keys.create 先执行").toBeTruthy();
      const res = await t.put(`/api/keys/${created.id}`, { isActive: false, dailyTokenLimit: 2000 });
      expect(res.status).toBe(200);
      expect(res.json?.key?.isActive).toBe(false);
      expect(res.json?.key?.dailyTokenLimit).toBe(2000);

      const read = await t.get(`/api/keys/${created.id}`);
      expect(read.json?.key?.dailyTokenLimit).toBe(2000);
    },
  },
  {
    id: "keys.delete",
    name: "DELETE /api/keys/:id 删除后不可再读，重复删除返回 404",
    run: async (t, expect) => {
      expect(created, "依赖 keys.create 先执行").toBeTruthy();
      const res = await t.del(`/api/keys/${created.id}`);
      expect(res.status).toBe(200);

      const read = await t.get(`/api/keys/${created.id}`);
      expect(read.status).toBe(404);

      const again = await t.del(`/api/keys/${created.id}`);
      expect(again.status).toBe(404);
      created = null;
    },
  },
];

export default cases;
