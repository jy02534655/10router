// 配额追踪模块业务用例：外部配额推送/删除、虚拟密钥鉴权、非法输入。
let apiKey = null;
let source = null;

const cases = [
  {
    id: "quota.invalid-source",
    name: "POST /api/external-quota/:source 非法来源名返回 400",
    run: async (t, expect) => {
      const res = await t.post(`/api/external-quota/${encodeURIComponent("BAD SOURCE")}`, { quotas: {} });
      expect(res.status).toBe(400);
    },
  },
  {
    id: "quota.unauthorized",
    name: "POST /api/external-quota/:source 未带密钥返回 401",
    run: async (t, expect) => {
      source = `${t.runTag}-quota`;
      const res = await t.post(`/api/external-quota/${source}`, { quotas: { primary: { remaining: 1 } } });
      expect(res.status).toBe(401);
    },
  },
  {
    id: "quota.create-key",
    name: "创建虚拟密钥用于外部配额推送",
    run: async (t, expect) => {
      const res = await t.post("/api/keys", { name: t.name("quota-key") });
      expect(res.status).toBe(201);
      expect(res.json?.key?.startsWith("sk-")).toBe(true);
      apiKey = res.json;
      t.track("apiKey", apiKey.id);
    },
  },
  {
    id: "quota.push",
    name: "POST /api/external-quota/:source 使用 Bearer 密钥推送成功",
    run: async (t, expect) => {
      expect(apiKey, "依赖 quota.create-key 先执行").toBeTruthy();
      const res = await t.post(
        `/api/external-quota/${source}`,
        { quotas: { primary: { remaining: 42, limit: 100 } } },
        { headers: { authorization: `Bearer ${apiKey.key}` } },
      );
      expect(res.status).toBe(200);
      expect(res.json?.ok).toBe(true);
      expect(res.json?.source).toBe(source);
      expect(res.json?.entries).toBe(1);
    },
  },
  {
    id: "quota.invalid-payload",
    name: "POST /api/external-quota/:source 嵌套配额值返回 400",
    run: async (t, expect) => {
      expect(apiKey, "依赖 quota.create-key 先执行").toBeTruthy();
      const res = await t.post(
        `/api/external-quota/${source}`,
        { quotas: { primary: { nested: { bad: true } } } },
        { headers: { authorization: `Bearer ${apiKey.key}` } },
      );
      expect(res.status).toBe(400);
    },
  },
  {
    id: "quota.delete",
    name: "DELETE /api/external-quota/:source 删除快照并清理密钥",
    run: async (t, expect) => {
      expect(apiKey, "依赖 quota.create-key 先执行").toBeTruthy();
      const res = await t.del(`/api/external-quota/${source}`, {
        headers: { authorization: `Bearer ${apiKey.key}` },
      });
      expect(res.status).toBe(200);
      expect(res.json?.removed).toBe(true);

      const again = await t.del(`/api/external-quota/${source}`, {
        headers: { authorization: `Bearer ${apiKey.key}` },
      });
      expect(again.json?.removed).toBe(false);

      const deleted = await t.del(`/api/keys/${apiKey.id}`);
      expect(deleted.status).toBe(200);
      apiKey = null;
    },
  },
];

export default cases;
