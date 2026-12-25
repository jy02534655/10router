// 优化器评估统一使用公开模型 ID（节点前缀/模型名）作为展示与比较键。
// 自定义节点的内部 UUID 只用于路由、凭据与冷却，不进入对外评估视图。
import { ANTHROPIC_COMPATIBLE_PREFIX, CUSTOM_EMBEDDING_PREFIX, OPENAI_COMPATIBLE_PREFIX } from "@/shared/constants/providers.js";
import { PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";

// 节点创建接口生成的内部 ID 形态：兼容节点固定前缀 + UUID，OpenAI 兼容节点额外带 API 类型。
// 只识别这些形态，避免把普通自定义供应商名误判成已删除节点。
const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const GENERATED_NODE_ID_PATTERN = new RegExp(
  `^(?:${ANTHROPIC_COMPATIBLE_PREFIX}${UUID_PATTERN}|${CUSTOM_EMBEDDING_PREFIX}${UUID_PATTERN}|${OPENAI_COMPATIBLE_PREFIX}(?:chat|responses)-${UUID_PATTERN})$`,
  "i",
);

function normalizedNodeId(node) {
  return typeof node?.id === "string" ? node.id.trim().toLowerCase() : "";
}

// 构建内部节点 ID（小写）到公开模型前缀的映射；纯函数，不查询数据库。
export function buildProviderNodeLookup(nodes) {
  const lookup = new Map();
  if (!Array.isArray(nodes)) return lookup;
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const id = normalizedNodeId(node);
    const prefix = typeof node.prefix === "string" ? node.prefix.trim() : "";
    if (id && prefix) lookup.set(id, prefix);
  }
  return lookup;
}

// 只替换首段匹配自定义节点的内部 ID，保留模型名中的斜杠与大小写。
export function toPublicModelId(model, lookup) {
  if (typeof model !== "string" || !(lookup instanceof Map)) return model;
  const slashIndex = model.indexOf("/");
  if (slashIndex <= 0) return model;
  const prefix = lookup.get(model.slice(0, slashIndex).trim().toLowerCase());
  if (!prefix) return model;
  const publicId = `${prefix}${model.slice(slashIndex)}`;
  return publicId === model ? model : publicId;
}

// 内置供应商别名对齐：注册表 id（如 minimax-code）→ 目录别名（mcode）。
// PROVIDER_ID_TO_ALIAS 已含 id→alias 映射（无别名时 alias=id，恒等不变化）。
// 只处理首段为已知注册表 id 的模型 ID；自定义节点 UUID / 手写 ID 原样保留。
export function toAliasModelId(model) {
  if (typeof model !== "string") return model;
  const slashIndex = model.indexOf("/");
  if (slashIndex <= 0) return model;
  const head = model.slice(0, slashIndex);
  const alias = PROVIDER_ID_TO_ALIAS[head] || PROVIDER_ID_TO_ALIAS[head.trim().toLowerCase()];
  if (!alias || alias === head) return model;
  const aliased = `${alias}${model.slice(slashIndex)}`;
  return aliased === model ? model : aliased;
}

function parseAssessedAt(row) {
  const timestamp = Date.parse(typeof row?.assessedAt === "string" ? row.assessedAt : "");
  return Number.isFinite(timestamp) ? timestamp : 0;
}

/**
 * 归一化评估记录：把自定义节点 UUID 映射为公开前缀，并按需折叠到每个模型/能力的最新一条。
 * nodes 必须是成功读取的节点数组才启用孤立节点过滤；null/undefined 表示读取失败。
 */
export function normalizeOptimizerAssessments(assessments, nodes, { fold = true, dropOrphanNodes = false } = {}) {
  if (!Array.isArray(assessments)) return [];
  const lookup = buildProviderNodeLookup(nodes);
  const nodesLoaded = Array.isArray(nodes);
  const currentNodeIds = new Set();
  if (nodesLoaded) {
    for (const node of nodes) {
      const id = normalizedNodeId(node);
      if (id) currentNodeIds.add(id);
    }
  }
  const normalized = [];
  for (const row of assessments) {
    if (!row || typeof row !== "object") continue;
    const canonicalModel = typeof row.model === "string" ? toAliasModelId(toPublicModelId(row.model, lookup)) : row.model;
    const nextRow = canonicalModel === row.model ? row : { ...row, model: canonicalModel };
    if (nodesLoaded && dropOrphanNodes && typeof canonicalModel === "string") {
      const slashIndex = canonicalModel.indexOf("/");
      const provider = slashIndex > 0 ? canonicalModel.slice(0, slashIndex).trim().toLowerCase() : "";
      // 仅清理已删除节点留下的生成式 UUID 记录；当前节点、内置供应商与任意手写 ID 保留。
      if (provider && GENERATED_NODE_ID_PATTERN.test(provider) && !currentNodeIds.has(provider)) continue;
    }
    normalized.push(nextRow);
  }
  if (!fold) return normalized;
  const latest = new Map();
  for (const row of normalized) {
    const model = typeof row.model === "string" ? row.model : "";
    const capability = String(row.capability || "text");
    const key = `${model}\u0000${capability}`;
    const timestamp = parseAssessedAt(row);
    const previous = latest.get(key);
    if (!previous || timestamp > previous.timestamp) latest.set(key, { row, timestamp });
  }
  return [...latest.values()].map((entry) => entry.row);
}
