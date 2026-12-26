// 跨模块交互用例：验证模块之间共享的数据契约，而不只是各自 CRUD。
// 顺序在所有单模块用例之后执行。
const cases = [
  {
    id: "interaction.combo-scope-flows-to-model-tools",
    name: "组合 → 智能路由授权范围 → 模型工具读取",
    run: async (t, expect) => {
      const nodeRes = await t.post("/api/provider-nodes", {
        type: "openai-compatible",
        apiType: "chat",
        name: t.name("ix-node"),
        prefix: t.nodePrefix("ix"),
        baseUrl: "http://127.0.0.1:1/v1",
      });
      expect(nodeRes.status).toBe(201);
      const node = nodeRes.json.node;
      t.track("providerNode", node.id);

      const connRes = await t.post("/api/providers", {
        provider: node.id,
        apiKey: "sk-auto-ix",
        name: t.name("ix-conn"),
      });
      expect(connRes.status).toBe(201);
      t.track("providerConnection", connRes.json.connection.id);

      const comboRes = await t.post("/api/combos", {
        name: t.name("ix-combo"),
        models: [`${node.prefix}/auto-model`],
      });
      expect(comboRes.status).toBe(201);
      const combo = comboRes.json;
      t.track("combo", combo.id);

      const optimizer = await t.get("/api/optimizer");
      const original = optimizer.json.settings;
      const patched = await t.patch("/api/optimizer", {
        autoOptimizer: { ...original, comboNames: [combo.name] },
      });
      expect(patched.status).toBe(200);

      const modelTools = await t.get("/api/model-tools");
      expect(modelTools.json.settings.comboNames).toContain(combo.name);

      const restored = await t.patch("/api/optimizer", {
        autoOptimizer: { ...original, comboNames: original.comboNames || [] },
      });
      expect(restored.status).toBe(200);

      const cleanupCombo = await t.del(`/api/combos/${combo.id}`);
      expect(cleanupCombo.status).toBe(200);
      const cleanupNode = await t.del(`/api/provider-nodes/${node.id}`);
      expect(cleanupNode.status).toBe(200);
    },
  },
  {
    id: "interaction.key-limit-usage",
    name: "API Key 限额 ↔ 用量记录（todayTokens 汇总）",
    run: async (t, expect) => {
      const keyRes = await t.post("/api/keys", { name: t.name("ix-key"), dailyTokenLimit: 1000 });
      expect(keyRes.status).toBe(201);
      const key = keyRes.json;
      t.track("apiKey", key.id);

      const endpoint = `/auto-test/${t.runTag}/chat`;
      await t.db.saveRequestUsage({
        apiKey: key.key,
        provider: t.name("ix-provider"),
        model: t.name("ix-model"),
        endpoint,
        tokens: { prompt_tokens: 60, completion_tokens: 40 },
        status: "ok",
        usageKey: `${t.runTag}-ix-usage`,
      });

      const list = await t.get("/api/keys");
      const found = list.json.keys.find((k) => k.id === key.id);
      expect(found).toBeTruthy();
      expect(found.todayTokens).toBeGreaterThanOrEqual(100);

      t.adapter.run("DELETE FROM usageHistory WHERE endpoint = ?", [endpoint]);
      const deleted = await t.del(`/api/keys/${key.id}`);
      expect(deleted.status).toBe(200);
    },
  },
  {
    id: "interaction.settings-security-consistency",
    name: "设置 requireLogin ↔ 安全状态口径一致",
    run: async (t, expect) => {
      const settings = await t.get("/api/settings/require-login");
      const security = await t.get("/api/security/status");
      expect(security.status).toBe(200);
      expect(security.json.requireLogin).toBe(settings.json.requireLogin);
    },
  },
];

export default cases;
