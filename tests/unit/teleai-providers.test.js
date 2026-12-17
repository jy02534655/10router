// TeleAI / TeleAgent 宿主侧静态目录契约：
// 两个产品是不同供应商（开放平台 API Key vs TeleAgent 门户 Cookie），
// 模型名大小写敏感、上游对未知 id 会静默回落，所以目录必须钉住。
import { describe, it, expect } from "vitest";

describe("TeleAI 供应商登记", () => {
  it("开放平台走 apikey 类目，TeleAgent 走门户 cookie 类目", async () => {
    const { APIKEY_PROVIDERS, WEB_COOKIE_PROVIDERS } = await import("../../src/shared/constants/providers.js");
    expect(APIKEY_PROVIDERS.teleai).toMatchObject({
      id: "teleai",
      alias: "teleai",
      category: "apikey",
      authType: "apikey",
    });
    expect(WEB_COOKIE_PROVIDERS.teleagent).toMatchObject({
      id: "teleagent",
      alias: "teleagent",
      category: "webCookie",
      authType: "cookie",
    });
  });

  it("TeleAI 开放平台模型目录包含官方 4 个 Chat Completions 模型（大小写敏感）", async () => {
    const { LOCAL_PROVIDER_MODELS } = await import("../../src/shared/constants/teleaiProviders.js");
    const ids = LOCAL_PROVIDER_MODELS.teleai.map((m) => m.id);
    expect(ids).toEqual([
      "Xing4.1-Preview",
      "Xing4.0-29B-A4B",
      "Xing4.0-29B-Intent",
      "TeleChat3-438B-A24B",
    ]);
  });

  it("TeleAgent 固定 5 个静态模型（无 /models 接口）", async () => {
    const { LOCAL_PROVIDER_MODELS } = await import("../../src/shared/constants/teleaiProviders.js");
    const ids = LOCAL_PROVIDER_MODELS.teleagent.map((m) => m.id);
    expect(ids).toEqual(["chat-pro", "chat-flagship", "chat-flash", "chat-lite", "chat-nano"]);
  });

  it("模型 id 不重复，且 getModelsByProviderId 优先返回宿主目录", async () => {
    const { LOCAL_PROVIDER_MODELS } = await import("../../src/shared/constants/teleaiProviders.js");
    const { getModelsByProviderId } = await import("../../src/shared/constants/models.js");
    for (const providerId of ["teleai", "teleagent"]) {
      const models = getModelsByProviderId(providerId);
      const ids = models.map((m) => m.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(models).toEqual(LOCAL_PROVIDER_MODELS[providerId]);
    }
  });
});
