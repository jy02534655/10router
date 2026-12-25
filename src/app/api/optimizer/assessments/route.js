// 模型能力评估查询与清理接口。
import { NextResponse } from "next/server";
import { clearOptimizerAssessments, getLatestOptimizerAssessments, listOptimizerAssessments } from "@/lib/db/index.js";
import { normalizeOptimizerAssessments } from "@/lib/optimizer/providerModelId.js";

// 读取当前节点；失败时返回 null，保留所有原始 UUID 评估。
async function loadProviderNodes() {
  try {
    const db = await import("@/lib/db/index.js");
    if (typeof db.getProviderNodes !== "function") return null;
    const nodes = await db.getProviderNodes();
    return Array.isArray(nodes) ? nodes : null;
  } catch {
    return null;
  }
}

// 返回最新评估或指定运行的历史记录。
export async function GET(request) {
  // 读取查询参数。
  const { searchParams } = new URL(request.url);
  // 有 runId 时查询该运行全部记录（保留历史）；否则返回每模型每能力最新结果并折叠。
  const runId = searchParams.get("runId");
  const [rawAssessments, nodes] = await Promise.all([
    runId
      ? listOptimizerAssessments({ runId, limit: 1000 })
      : getLatestOptimizerAssessments(),
    loadProviderNodes(),
  ]);
  // 统一归一化为公开前缀 ID；仅最新视图折叠重复项，并清理已删除生成式节点记录。
  const assessments = normalizeOptimizerAssessments(rawAssessments, nodes, { fold: !runId, dropOrphanNodes: true });
  // 返回列表。
  return NextResponse.json({ assessments });
}

// 清空评估历史，可选 model 参数只清理一个模型。
export async function DELETE(request) {
  // 读取可选模型参数。
  const { searchParams } = new URL(request.url);
  // 执行清理。
  const result = await clearOptimizerAssessments(searchParams.get("model"));
  // 返回删除结果。
  return NextResponse.json(result);
}
