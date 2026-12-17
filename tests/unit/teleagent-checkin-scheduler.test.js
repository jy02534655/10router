// TeleAgent 每日自动签到调度器（teleagentCheckin）——
// 资格过滤、当日闭环 memoize、调度间隔纪律，以及「调度器与手动入口共用同一份
// 签到例程」的契约（续期后的 new Cookie 必须落库）。
import { describe, it, expect, vi, beforeEach } from "vitest";

const { proxyFetchMock, db } = vi.hoisted(() => ({
  proxyFetchMock: vi.fn(),
  db: { connections: [], settings: {}, updates: [] },
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({
  proxyAwareFetch: (...args) => proxyFetchMock(...args),
}));
vi.mock("../../src/lib/network/connectionProxy.js", () => ({
  resolveConnectionProxyConfig: vi.fn(async () => ({})),
}));
vi.mock("../../src/lib/localDb.js", () => ({
  getSettings: vi.fn(async () => db.settings),
  updateSettings: vi.fn(async (patch) => {
    db.settings = { ...db.settings, ...patch };
  }),
  getProviderConnections: vi.fn(async ({ provider } = {}) =>
    db.connections.filter((c) => !provider || c.provider === provider),
  ),
  updateProviderConnection: vi.fn(async (id, patch) => {
    db.updates.push({ id, patch });
  }),
}));

const STATUS_MARK = "/companyStore/v2/checkDayTask";
const CLAIM_MARK = "/companyStore/checkTask";
const REFRESH_MARK = "/superCowork/sapi/cowork/auth/token-refresh";

const PORTAL = (dailyTask = {}) =>
  new Response(JSON.stringify({
    code: 200,
    msg: "success",
    data: {
      daily_task: {
        visible: true,
        daily_claimable_points: 100,
        claimed_today: false,
        total_claim_days: 3,
        total_claimed_points: 300,
        ...dailyTask,
      },
    },
  }), { status: 200, headers: { "Content-Type": "application/json" } });

const HTTP_JSON = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function conn(overrides = {}) {
  return {
    id: "ta-1",
    provider: "teleagent",
    isActive: true,
    name: "TeleAgent 测试",
    apiKey: "operationToken=op-token; operToken=oper-token; userId=42",
    providerSpecificData: {},
    ...overrides,
  };
}

function scriptedFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
  fn.calls = calls;
  return fn;
}

beforeEach(async () => {
  db.connections = [];
  db.settings = {};
  db.updates = [];
  proxyFetchMock.mockReset();
  const svc = await import("../../src/sse/services/teleagentCheckin.js");
  svc._resetTeleagentCheckinState();
});

describe("TeleAgent 自动签到 — 资格过滤", () => {
  it("启用的 teleagent 连接且已导入凭据才参与", async () => {
    const { isEligibleTeleagentConnection } = await import("../../src/sse/services/teleagentCheckin.js");
    expect(isEligibleTeleagentConnection(conn())).toBe(true);
    expect(isEligibleTeleagentConnection(conn({ provider: "teleai" }))).toBe(false);
    expect(isEligibleTeleagentConnection(conn({ isActive: false }))).toBe(false);
    expect(isEligibleTeleagentConnection(conn({ external: true }))).toBe(false);
    expect(isEligibleTeleagentConnection(conn({ apiKey: "" }))).toBe(false);
    expect(isEligibleTeleagentConnection(null)).toBe(false);
  });
});

describe("TeleAgent 自动签到 — 调度纪律", () => {
  it("tick 间隔 ≈2h + 10min 抖动，且下限 1s", async () => {
    const { msUntilNextTick } = await import("../../src/sse/services/teleagentCheckin.js");
    expect(msUntilNextTick(Date.now(), () => 0)).toBe(2 * 60 * 60 * 1000);
    const max = msUntilNextTick(Date.now(), () => 0.999);
    expect(max).toBeGreaterThan(2 * 60 * 60 * 1000);
    expect(max).toBeLessThanOrEqual(2 * 60 * 60 * 1000 + 10 * 60 * 1000);
  });

  it("start/stop 幂等，reset 后可再次启动", async () => {
    const svc = await import("../../src/sse/services/teleagentCheckin.js");
    const first = svc.startTeleagentCheckin();
    const second = svc.startTeleagentCheckin();
    expect(second).toBe(false);
    expect(svc.stopTeleagentCheckin()).toBe(first === true);
    svc._resetTeleagentCheckinState();
    expect(svc.startTeleagentCheckin()).toBe(true);
    svc._resetTeleagentCheckinState();
  });
});

describe("TeleAgent 自动签到 — tick 行为", () => {
  it("未签的连接领取成功后写入当日 memo，并在同日下一轮跳过", async () => {
    const svc = await import("../../src/sse/services/teleagentCheckin.js");
    db.connections = [conn({ id: "ta-tick" })];
    let claimed = false;
    const fetchFn = scriptedFetch((url) => {
      if (url.includes(STATUS_MARK)) return PORTAL({ claimed_today: claimed, total_claimed_points: claimed ? 400 : 300 });
      if (url.includes(CLAIM_MARK)) {
        claimed = true;
        return HTTP_JSON({ code: 200, data: {} });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const first = await svc.runTeleagentCheckinTick({ fetch: fetchFn });
    expect(first).toHaveLength(1);
    expect(first[0].status).toBe("checked-in");
    expect(first[0].points).toBe(100);
    expect(db.settings.teleagentDailyDone["ta-tick"]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const callsBefore = fetchFn.calls.length;
    const second = await svc.runTeleagentCheckinTick({ fetch: fetchFn });
    expect(second).toHaveLength(0);
    expect(fetchFn.calls.length).toBe(callsBefore);
  });

  it("今日已签的连接记为当日闭环（already 也算），不重复领取", async () => {
    const svc = await import("../../src/sse/services/teleagentCheckin.js");
    db.connections = [conn({ id: "ta-already" })];
    const fetchFn = scriptedFetch(() => PORTAL({ claimed_today: true }));

    const results = await svc.runTeleagentCheckinTick({ fetch: fetchFn });
    expect(results[0].status).toBe("already");
    expect(fetchFn.calls.some((c) => c.url.includes(CLAIM_MARK))).toBe(false);
    expect(db.settings.teleagentDailyDone["ta-already"]).toBeTruthy();
  });

  it("失败不记当日 memo（下一轮仍会重试）", async () => {
    const svc = await import("../../src/sse/services/teleagentCheckin.js");
    db.connections = [conn({ id: "ta-fail" })];
    const fetchFn = scriptedFetch((url) => {
      if (url.includes(REFRESH_MARK)) return HTTP_JSON({ code: 40111 }, 401);
      return PORTAL({ visible: false });
    });

    const results = await svc.runTeleagentCheckinTick({ fetch: fetchFn });
    expect(results[0].status).toBe("failed");
    expect(db.settings.teleagentDailyDone["ta-fail"]).toBeUndefined();
  });

  it("续期成功时把新 Cookie 落库，且不把内部字段回传", async () => {
    const svc = await import("../../src/sse/services/teleagentCheckin.js");
    db.connections = [conn({ id: "ta-refresh" })];
    let refreshed = false;
    let claimed = false;
    const fetchFn = scriptedFetch((url) => {
      if (url.includes(REFRESH_MARK)) {
        refreshed = true;
        return HTTP_JSON({ code: 200, data: { accessToken: "op-token-new" } });
      }
      if (url.includes(STATUS_MARK)) {
        if (!refreshed) return HTTP_JSON({ code: 401, msg: "未登录" }, 401);
        return PORTAL({ claimed_today: claimed, total_claimed_points: claimed ? 400 : 300 });
      }
      if (url.includes(CLAIM_MARK)) {
        claimed = true;
        return HTTP_JSON({ code: 200, data: {} });
      }
      throw new Error(`unexpected url ${url}`);
    });

    const results = await svc.runTeleagentCheckinTick({ fetch: fetchFn });
    expect(results[0].status).toBe("checked-in");
    expect(results[0].refreshedCookie).toBeUndefined();
    expect(db.updates).toHaveLength(1);
    expect(db.updates[0].id).toBe("ta-refresh");
    expect(db.updates[0].patch.apiKey).toContain("operationToken=op-token-new");
    expect(db.updates[0].patch.apiKey).toContain("operToken=oper-token");
  });

  it("没有符合条件的连接时直接返回空，不发请求", async () => {
    const svc = await import("../../src/sse/services/teleagentCheckin.js");
    db.connections = [conn({ provider: "teleai", id: "not-teleagent" })];
    const fetchFn = scriptedFetch(() => PORTAL());
    await expect(svc.runTeleagentCheckinTick({ fetch: fetchFn })).resolves.toEqual([]);
    expect(fetchFn.calls).toHaveLength(0);
  });
});
