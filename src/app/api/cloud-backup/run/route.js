import { NextResponse } from "next/server";
import { isCloudBackupAuthorized } from "@/lib/cloudBackup/routeAuth";
import { runCloudBackup } from "@/lib/cloudBackup/service";

// POST /api/cloud-backup/run — 立即备份：导出配置快照并分片上传到已配置的云端
export async function POST(request) {
  try {
    if (!(await isCloudBackupAuthorized(request))) {
      return NextResponse.json({ error: "Invalid password" }, { status: 401 });
    }
    const data = await runCloudBackup();
    return NextResponse.json({ success: true, ...data });
  } catch (error) {
    console.log("Error running cloud backup:", error);
    return NextResponse.json(
      { error: error?.message || "Failed to run cloud backup" },
      { status: error?.status || 400 }
    );
  }
}
