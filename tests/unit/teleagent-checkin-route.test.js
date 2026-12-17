// TeleAgent 手动签到路由契约：
//   POST /api/usage/[connectionId]/teleagent-checkin
// 只做连接校验 + 结果透传；续期后的 Cookie 落回 providerConnections（加密存储）。
import { describe, it, expect, vi, beforeEach } from "vitest";

const { dbMock, serviceMock, overviewMock } = vi.hoisted(() => ({
  dbMock: {
    getProviderConnectionById: vi.fn(),
    updateProviderConnection: vi.fn(),
  },
  serviceMock: vi.fn(),
  overviewMock: vi.fn(),
}));

vi.mock("@/lib/localDb", () => dbMock);
vi.mock("@/sse/services/teleagentCheckin.js", () => ({
  checkinTeleagentConnection: serviceMock,
  fetchTeleagentOverview: overviewMock,
}));

const { POST, GET } = await import("../../src/app/api/usage/[connectionId]/teleagent-checkin/route.js");

const ctx = (connectionId = "ta-1") => ({ params: Promise.resolve({ connectionId }) });
const req = () => new Request("http://localhost/api/usage/ta-1/teleagent-checkin", { method: "POST" });
const getReq = () => new Request("http://localhost/api/usage/ta-1/teleagent-checkin");

describe("TeleAgent 签到路由契约", () => {
  beforeEach(() => {
    dbMock.getProviderConnectionById.mockReset();
    dbMock.updateProviderConnection.mockReset();
    serviceMock.mockReset();
    overviewMock.mockReset();
  });

  it("连接不存在 → 404", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue(null);
    const res = await POST(req(), ctx());
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: "Connection not found" });
    expect(serviceMock).not.toHaveBeenCalled();
  });

  it("非 TeleAgent 连接 → 400", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "x", provider: "lingxi" });
    const res = await POST(req(), ctx("x"));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining("TeleAgent") });
    expect(serviceMock).not.toHaveBeenCalled();
  });

  it("今日已签 → 200 already 透传", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({ status: "already", claimed: false, points: 0, message: "今日已签到" });
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "already", claimed: false, message: "今日已签到" });
  });

  it("签到成功 → 200 checked-in + 积分", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({ status: "checked-in", claimed: true, points: 100, message: "签到成功，+100 积分" });
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "checked-in", claimed: true, points: 100 });
  });

  it("失败原因 → 200 failed（UI 直接回显 message）", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({ status: "failed", claimed: false, points: 0, message: "签到凭据已过期，自动续期失败，请重新导入 operationToken / Cookie" });
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "failed", message: expect.stringContaining("重新导入") });
  });

  it("续期成功 → 把新 Cookie 写回连接，响应里不暴露内部字段", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({
      status: "checked-in",
      claimed: true,
      points: 100,
      message: "签到成功，+100 积分",
      refreshedCookie: "operationToken=new; operToken=op; userId=42",
    });
    dbMock.updateProviderConnection.mockResolvedValue({});
    const res = await POST(req(), ctx());
    const body = await res.json();
    expect(dbMock.updateProviderConnection).toHaveBeenCalledWith("ta-1", {
      apiKey: "operationToken=new; operToken=op; userId=42",
    });
    expect(body.refreshedCookie).toBeUndefined();
    expect(body.status).toBe("checked-in");
  });

  it("落库失败不影响签到结果", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockResolvedValue({
      status: "checked-in", claimed: true, points: 100, message: "签到成功", refreshedCookie: "operationToken=new",
    });
    dbMock.updateProviderConnection.mockRejectedValue(new Error("db write failed"));
    const res = await POST(req(), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "checked-in" });
  });

  it("服务异常 → 500", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    serviceMock.mockRejectedValue(new Error("boom"));
    const res = await POST(req(), ctx());
    expect(res.status).toBe(500);
  });
});

describe("TeleAgent 概览路由契约（GET，只读）", () => {
  beforeEach(() => {
    dbMock.getProviderConnectionById.mockReset();
    dbMock.updateProviderConnection.mockReset();
    overviewMock.mockReset();
  });

  it("连接不存在 → 404，不调用服务", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue(null);
    const res = await GET(getReq(), ctx());
    expect(res.status).toBe(404);
    expect(overviewMock).not.toHaveBeenCalled();
  });

  it("非 TeleAgent 连接 → 400", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "x", provider: "teleai" });
    const res = await GET(getReq(), ctx("x"));
    expect(res.status).toBe(400);
    expect(overviewMock).not.toHaveBeenCalled();
  });

  it("概览透传：签到状态 + 积分余额，且不触发领取", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    overviewMock.mockResolvedValue({
      status: "ok",
      daily: { claimedToday: true, claimable: 100, totalPoints: 900 },
      balance: 1234,
    });
    const res = await GET(getReq(), ctx());
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toMatchObject({ status: "ok", balance: 1234 });
    expect(body.daily.claimedToday).toBe(true);
    expect(overviewMock).toHaveBeenCalledTimes(1);
  });

  it("续期成功 → 新 Cookie 落库，响应不暴露内部字段", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    overviewMock.mockResolvedValue({
      status: "ok",
      daily: { claimedToday: false },
      balance: 10,
      refreshedCookie: "operationToken=new; operToken=op; userId=42",
    });
    dbMock.updateProviderConnection.mockResolvedValue({});
    const res = await GET(getReq(), ctx());
    const body = await res.json();
    expect(dbMock.updateProviderConnection).toHaveBeenCalledWith("ta-1", {
      apiKey: "operationToken=new; operToken=op; userId=42",
    });
    expect(body.refreshedCookie).toBeUndefined();
    expect(body.balance).toBe(10);
  });

  it("服务异常 → 500", async () => {
    dbMock.getProviderConnectionById.mockResolvedValue({ id: "ta-1", provider: "teleagent" });
    overviewMock.mockRejectedValue(new Error("boom"));
    const res = await GET(getReq(), ctx());
    expect(res.status).toBe(500);
  });
});
