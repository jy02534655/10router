// 供应商模块业务用例：自定义节点 + API Key 连接、脱敏、重名保护、级联删除。
const BASE_URL = "http://127.0.0.1:1/v1";
let node = null;
let connection = null;

const cases = [
  {
    id: "providers.list",
    name: "GET /api/providers 与 /api/provider-nodes 返回数组",
    run: async (t, expect) => {
      const providers = await t.get("/api/providers");
      expect(providers.status).toBe(200);
      expect(Array.isArray(providers.json?.connections)).toBe(true);

      const nodes = await t.get("/api/provider-nodes");
      expect(nodes.status).toBe(200);
      expect(Array.isArray(nodes.json?.nodes)).toBe(true);
    },
  },
  {
    id: "providers.validation",
    name: "POST /api/providers 拒绝未知供应商与缺失密钥",
    run: async (t, expect) => {
      const unknown = await t.post("/api/providers", { provider: "not-a-provider", apiKey: "x", name: t.name("bad") });
      expect(unknown.status).toBe(400);

      const noKey = await t.post("/api/providers", { provider: "openai", name: t.name("no-key") });
      expect(noKey.status).toBe(400);
    },
  },
  {
    id: "providers.create-node",
    name: "POST /api/provider-nodes 创建 OpenAI 兼容节点",
    run: async (t, expect) => {
      const res = await t.post("/api/provider-nodes", {
        type: "openai-compatible",
        apiType: "chat",
        name: t.name("node"),
        prefix: t.nodePrefix(),
        baseUrl: BASE_URL,
      });
      expect(res.status).toBe(201);
      expect(res.json?.node?.id).toBeTruthy();
      expect(res.json?.node?.prefix).toBe(t.nodePrefix());
      node = res.json.node;
      t.track("providerNode", node.id);
    },
  },
  {
    id: "providers.node-validation",
    name: "POST /api/provider-nodes 缺少名称/前缀返回 400",
    run: async (t, expect) => {
      const missingName = await t.post("/api/provider-nodes", { prefix: t.nodePrefix("x"), apiType: "chat" });
      expect(missingName.status).toBe(400);

      const missingPrefix = await t.post("/api/provider-nodes", { name: t.name("x"), apiType: "chat" });
      expect(missingPrefix.status).toBe(400);
    },
  },
  {
    id: "providers.create-connection",
    name: "POST /api/providers 为节点创建连接且不回显明文密钥",
    run: async (t, expect) => {
      expect(node, "依赖 providers.create-node 先执行").toBeTruthy();
      const res = await t.post("/api/providers", {
        provider: node.id,
        apiKey: "sk-auto-test-secret",
        name: t.name("conn"),
      });
      expect(res.status).toBe(201);
      expect(res.json?.connection?.id).toBeTruthy();
      expect(res.json?.connection?.apiKey).toBeUndefined();
      connection = res.json.connection;
      t.track("providerConnection", connection.id);
    },
  },
  {
    id: "providers.list-masks-secret",
    name: "GET /api/providers 列表中连接脱敏并带上节点 Base URL",
    run: async (t, expect) => {
      expect(connection, "依赖 providers.create-connection 先执行").toBeTruthy();
      const res = await t.get("/api/providers");
      const found = res.json.connections.find((c) => c.id === connection.id);
      expect(found).toBeTruthy();
      expect(found.apiKey).toBeUndefined();
      expect(found.providerSpecificData?.baseUrl).toBe(BASE_URL);
      expect(JSON.stringify(found)).not.toContain("sk-auto-test-secret");
    },
  },
  {
    id: "providers.duplicate-name",
    name: "POST /api/providers 同名连接返回 409",
    run: async (t, expect) => {
      expect(node, "依赖 providers.create-node 先执行").toBeTruthy();
      const res = await t.post("/api/providers", {
        provider: node.id,
        apiKey: "sk-auto-test-2",
        name: t.name("conn"),
      });
      expect(res.status).toBe(409);
      expect(res.json?.code).toBe("PROVIDER_NAME_CONFLICT");
    },
  },
  {
    id: "providers.cascade-delete",
    name: "DELETE /api/provider-nodes/:id 级联删除其连接",
    run: async (t, expect) => {
      expect(node, "依赖 providers.create-node 先执行").toBeTruthy();
      const res = await t.del(`/api/provider-nodes/${node.id}`);
      expect(res.status).toBe(200);

      const providers = await t.get("/api/providers");
      expect(providers.json.connections.some((c) => c.id === connection?.id)).toBe(false);

      const again = await t.del(`/api/provider-nodes/${node.id}`);
      expect(again.status).toBe(404);
      node = null;
      connection = null;
    },
  },
];

export default cases;
