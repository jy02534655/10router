import { NextResponse } from "next/server";
import { isCloudBackupAuthorized } from "@/lib/cloudBackup/routeAuth";
import { listLogs, clearLogs } from "@/lib/cloudBackup/store";

// GET /api/cloud-backup/log?limit=20 — 备份/恢复记录（时间倒序）
export async function GET(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const limit = new URL(request.url).searchParams.get("limit") || 20;
    const logs = await listLogs({ limit });
    return NextResponse.json({ logs });
  } catch (error) {
    console.log("Error reading cloud backup log:", error);
    return NextResponse.json({ error: "Failed to read cloud backup log" }, { status: 500 });
  }
}

// DELETE /api/cloud-backup/log — 清空备份/恢复记录
export async function DELETE(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const deleted = await clearLogs();
    return NextResponse.json({ success: true, deleted });
  } catch (error) {
    console.log("Error clearing cloud backup log:", error);
    return NextResponse.json({ error: "Failed to clear cloud backup log" }, { status: 500 });
  }
}
