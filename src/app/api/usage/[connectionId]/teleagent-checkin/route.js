// TeleAgent 手动每日签到（门户 operationToken / Cookie）。
// 与自动调度无关：只有用户点击连接行里的「每日签到」才会触发。
import { getProviderConnectionById, updateProviderConnection } from "@/lib/localDb";
import { checkinTeleagentConnection, fetchTeleagentOverview } from "@/sse/services/teleagentCheckin.js";

async function persistRefreshedCookie(connectionId, result) {
  if (!result.refreshedCookie) return;
  try {
    await updateProviderConnection(connectionId, { apiKey: result.refreshedCookie });
  } catch (error) {
    console.warn(`[TeleAgent Checkin] persist refreshed token failed: ${error.message}`);
  }
  delete result.refreshedCookie;
}

/**
 * GET /api/usage/[connectionId]/teleagent-checkin
 *
 * 只读概览（不会领取）：签到状态 + 积分余额。
 *   200 { status: "ok", daily: { claimedToday, claimable, totalPoints, … }, balance: N|null }
 *   200 { status: "failed", message, daily: null, balance: null }
 *   404 连接不存在；400 非 TeleAgent 连接。
 */
export async function GET(request, { params }) {
  try {
    const { connectionId } = await params;
    const connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    if (connection.provider !== "teleagent") {
      return Response.json({ error: "Daily check-in is only available for TeleAgent connections." }, { status: 400 });
    }

    const result = await fetchTeleagentOverview(connection);
    await persistRefreshedCookie(connectionId, result);
    return Response.json(result);
  } catch (error) {
    console.warn(`[TeleAgent Checkin] ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}

/**
 * POST /api/usage/[connectionId]/teleagent-checkin
 *
 * 契约：
 *   200 { status: "already", claimed: false, points: 0, message: "今日已签到" }
 *   200 { status: "checked-in", claimed: true, points: N, message: "签到成功，+N 积分" }
 *   200 { status: "failed", claimed: false, points: 0, message: 原因 }
 *   404 连接不存在；400 非 TeleAgent 连接。
 */
export async function POST(request, { params }) {
  try {
    const { connectionId } = await params;
    const connection = await getProviderConnectionById(connectionId);
    if (!connection) return Response.json({ error: "Connection not found" }, { status: 404 });
    if (connection.provider !== "teleagent") {
      return Response.json({ error: "Daily check-in is only available for TeleAgent connections." }, { status: 400 });
    }

    const result = await checkinTeleagentConnection(connection);

    // 续期成功才落库；写回可再解析的 Cookie 形式，不影响其它连接字段。
    await persistRefreshedCookie(connectionId, result);

    return Response.json(result);
  } catch (error) {
    console.warn(`[TeleAgent Checkin] ${error.message}`);
    return Response.json({ error: error.message }, { status: 500 });
  }
}
