// 可达性探针补卡兜底：评估记录里出现、但当前目录没有的模型，只有在其供应商
// 仍属于「当前目录或已配置连接」时才补成卡片；已删账号/已移除供应商的残留评估不显示。
// 纯函数，不查询数据库，供读取端与服务端共用。
import { PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { isRemovedProviderId } from "@/lib/removedProviders.js";

// 目录模型 ID 集合（含 owned_by 供应商前缀），用于判断评估记录是否仍对应目录项。
export function buildModelCatalogSet(models) {
  const ids = new Set();
  const providers = new Set();
  if (Array.isArray(models)) {
    for (const model of models) {
      if (!model || typeof model !== "object") continue;
      if (typeof model.id === "string" && model.id) ids.add(model.id.trim().toLowerCase());
      const provider = model.provider || model.owned_by;
      if (typeof provider === "string" && provider) providers.add(provider.trim().toLowerCase());
    }
  }
  return { ids, providers };
}

// 已配置连接 + 自定义节点：provider id、其目录别名、以及节点前缀都属于「仍有来源」的供应商。
// 评估键已做 alias 归一化（如 minimax-code → mcode），而配置列表仍用注册表 id，
// 所以这里同时收录 id 与 alias，避免把「已配置但当前目录没有模型」的供应商误判成已删。
export function buildProviderSourceSet(providers, providerNames) {
  const set = new Set();
  if (Array.isArray(providers)) {
    for (const item of providers) {
      const pid = item?.provider;
      if (typeof pid !== "string" || !pid) continue;
      const key = pid.trim().toLowerCase();
      set.add(key);
      // 注册表别名（minimax-code → mcode 等）：归一化后的评估键用别名，这里一并收录。
      const alias = PROVIDER_ID_TO_ALIAS[pid] || PROVIDER_ID_TO_ALIAS[key];
      if (typeof alias === "string" && alias && alias.toLowerCase() !== key) set.add(alias.trim().toLowerCase());
    }
  }
  if (providerNames && typeof providerNames === "object") {
    for (const key of Object.keys(providerNames)) {
      if (typeof key === "string" && key) set.add(key.trim().toLowerCase());
    }
  }
  return set;
}

// 判断一条评估记录是否应补卡：模型不在目录、但供应商仍在目录或已配置来源时保留。
export function isSupplementableAssessment(modelId, catalog, sourceSet) {
  if (typeof modelId !== "string" || !catalog || !(sourceSet instanceof Set)) return false;
  const idKey = modelId.trim().toLowerCase();
  const slash = idKey.indexOf("/");
  const provider = slash > 0 ? idKey.slice(0, slash) : idKey;
  // 目录里已有这条模型，或模型的供应商仍在目录/已配置 → 可补卡。
  if (catalog.ids.has(idKey)) return true;
  if (!provider) return false;
  // 已整体移除的供应商（teleagent/teleai）直接过滤，不依赖目录/连接状态。
  if (isRemovedProviderId(provider)) return false;
  return catalog.providers.has(provider) || sourceSet.has(provider);
}