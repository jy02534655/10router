import { NextResponse } from "next/server";
import { isCloudBackupAuthorized } from "@/lib/cloudBackup/routeAuth";
import { getStateView, saveCloudBackupConfig } from "@/lib/cloudBackup/service";

// GET /api/cloud-backup — 云端备份状态（provider / 配置脱敏 / 上次结果 / 定时间隔）
export async function GET(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    return NextResponse.json(await getStateView());
  } catch (error) {
    console.log("Error reading cloud backup state:", error);
    return NextResponse.json({ error: "Failed to read cloud backup state" }, { status: 500 });
  }
}

// PUT /api/cloud-backup — 保存配置 { provider, config, intervalMin }
// 密钥字段留空（或 ***）表示不修改已保存密钥；intervalMin 为 1-4320 的整数分钟，空 = 关闭定时。
export async function PUT(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const body = await request.json().catch(() => ({}));
    const data = await saveCloudBackupConfig(body || {});
    return NextResponse.json(data);
  } catch (error) {
    console.log("Error saving cloud backup config:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to save cloud backup config" },
      { status: error?.status || 400 }
    );
  }
}
