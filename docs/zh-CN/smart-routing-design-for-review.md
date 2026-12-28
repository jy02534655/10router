# 10Router 智能路由模块 — 外部 AI 评审文档

> **⚠️ 历史快照（2025-12 状态，基于分支 `local/optimizer-v1.8.7`）**：本文描述的历史日志分析子系统（`historyAdvisor.js` / `analyzer.js` / `analysisService.js` / `optimizerScheduler.js` 定时分析 / `api/optimizer/history` / `api/optimizer/issues`）已在后续重构中**移除或改造**（现行历史分析走 `coldStartJob.js` 冷启动 job + 规则管线 + AI 归纳回放闸门；冷却状态经 `api/optimizer/rate-limits` 暴露）。现行架构与模块清单以
> `docs/zh-CN/smart-routing-and-model-tools-technical-review.md` 与 `docs/zh-CN/ARCHITECTURE.md` 为准。
> **分支**：`local/optimizer-v1.8.7`（基于 main + 限流冷却/历史分析迭代）
> **代码边界**：`open-sse/` 引擎层白名单文件 + `src/lib/optimizer/` / `src/sse/services/optimizer*` 宿主层（现行白名单共 41 个文件，见 `scripts/check-open-sse-boundary.mjs`）
> **测试**：33 个优化器相关 Vitest 文件，76+ 定向用例
> **读者定位**：外部 AI 评审者（不需要运行项目也能评审设计质量）

---

## 0. 目录

1. [背景：这个项目在解决什么问题](#1-背景这个项目在解决什么问题)
2. [整体架构与请求生命周期](#2-整体架构与请求生命周期)
3. [智能路由模块分层图](#3-智能路由模块分层图)
4. [核心子系统设计](#4-核心子系统设计)
   - 4.1 [供应商级实时限流冷却](#41-供应商级实时限流冷却)
   - 4.2 [历史日志扫描与建议生成](#42-历史日志扫描与建议生成)
   - 4.3 [请求前策略引擎（optimizerPolicy.js）](#43-请求前策略引擎optimizerpolicyjs)
   - 4.4 [路由主循环（handleComboChat）](#44-路由主循环handlecombouchat)
   - 4.5 [前置过滤可观测性（prefilterTrace.js）](#45-前置过滤可观测性prefiltertracejs)
5. [供应商别名归一化](#5-供应商别名归一化)
6. [引擎/宿主边界约束](#6-引擎宿主边界约束)
7. [已知限制与开放问题](#7-已知限制与开放问题)
8. [评审建议重点关注](#8-评审建议重点关注)
9. [关键文件索引](#9-关键文件索引)

---

## 1. 背景：这个项目在解决什么问题

### 1.1 产品定位

10Router 是一个**本地 AI 路由网关 + Next.js 仪表盘**。它暴露一个 OpenAI 兼容端点（`/v1/*`），将流量路由到 **40+ 上游供应商**（CodeBuddy、Loomy、Qoder、QwenWork、OpenAI、Anthropic、Gemini…），具备：

- 跨供应商格式翻译（OpenAI 格式 ↔ Claude ↔ Gemini ↔ Kiro/Cursor 二进制协议）
- 模型组合 fallback（多模型序列，首个成功即返回）
- 账号级 fallback（每供应商多账号 + 后台刷新防风控抖动）
- OAuth + API-key 凭据管理
- 可选的"融合"（所有模型并发出答，裁判模型综合）和"路由"（先用决策模型选成员）模式

### 1.2 智能路由（Optimizer）要解决的问题

在真实运行中，用户观察到以下痛点：

| # | 现象 | 直接后果 |
|---|---|---|
| A | 某个供应商短时间内连续 429 | 同一组合里所有请求都浪费时间去撞墙，然后再 fallback |
| B | 一个供应商收到 `Retry-After: 1800`（额度重置窗口 30min） | 即使是"请求频率"类限流也被锁 30 分钟 |
| C | 历史日志里某个供应商反复出问题，但仪表盘只是展示 | 用户需要自己看日志决定要不要临时降权 |
| D | 请求涉及图片，但组合里排在最前面的模型不支持 vision | 客户端可能收到格式错误或降级响应 |
| E | 已屏蔽的供应商在可达性探针里仍出现 | 屏蔽和候选的供应商标识不统一（alias vs registry id） |

**Optimizer 模块的核心目标**：在"请求到达 → 选择候选 → 执行"这条链上，不修改原始组合配置、只在运行时动态调整候选顺序和首选集合，让路由更聪明。

### 1.3 设计红线（硬约束）

1. **绝不修改原始组合配置**：自动优化策略只在请求前的内存中生效，用户在 UI 里手动保存的组合不受影响
2. **组合成员 + 已授权适配器 = 候选上限**：不跨组合随意挑选模型
3. **规则默认停用**：AI 生成的策略建议默认 `enabled: false`，用户确认后才生效
4. **引擎/宿主边界锁死**：引擎层（`open-sse/`）是与供应商无关的纯函数层，宿主层（`src/`）持有 DB 和用户配置

---

## 2. 整体架构与请求生命周期

```
客户端 (Claude Code / Codex CLI / 浏览器)
    ↓ POST /v1/chat/completions
Next.js 路由 (src/app/api/v1/chat/completions/route.js)
    ↓
src/sse/handlers/chat.js  ——  解析模型或组合名，展开组合成员
    ↓
┌─────────────────────────────────────────────────────────────┐
│                    智能路由决策层                              │
│                                                             │
│  ① optimizerRuntime.js  读取 DB 中的活动动作/规则快照         │
│  ② applyOptimizerPolicy()   纯函数，重排候选顺序              │
│  ③ inspectModelRateLimits()  检查供应商级实时冷却表            │
│  ④ detectRequiredCapabilities()  识别请求需要的模态能力        │
│  ⑤ reorderByCapabilities()  硬能力优先重排                    │
│                                                             │
│  结果：candidates = [首选模型, 备选1, 备选2, ...]              │
└─────────────────────────────────────────────────────────────┘
    ↓
open-sse/services/combo.js  handleComboChat()
    ↓ 遍历 candidates，对每个：
    │   ├─ 冷却跳过（inspectModelRateLimits 返回 cooling）
    │   ├─ 调用 handleSingleModel → chatCore.js → executor → 上游
    │   ├─ 成功（2xx）→ 返回 SSE
    │   ├─ 429 → recordModelRateLimit() 写入供应商级冷却表
    │   ├─ 认证错误 → accountFallback.js 切账号
    │   └─ 不可 fallback 错误 → 继续下一个候选
    ↓
全部失败 → 返回最后的错误响应
```

**关键分层原则**：
- 策略计算是**纯函数**（不碰 DB、不做网络 I/O）
- DB 读取只在 `optimizerRuntime.js` 里做（后台刷新 + 失败时保留旧快照）
- 冷却状态是**进程内内存表**（Symbol.for + Map），不跨 worker 共享

---

## 3. 智能路由模块分层图

```
┌─────────────────────────────────────────────────────────────────┐
│                        UI 层（Next.js Dashboard）                 │
│  自动优化设置页 │ 运行/摘要页 │ 活动策略面板 │ 可达性探针 │ 组合生成 │
└─────────────────────────────────────────────────────────────────┘
                              ↓ DB API（/api/optimizer/*）
┌─────────────────────────────────────────────────────────────────┐
│                        宿主层（src/）                              │
│                                                                  │
│  src/lib/optimizer/          src/sse/services/                   │
│  ├─ coldStartJob.js ←──      ├─ optimizerRuntime.js  ← 快照刷新  │
│  ├─ logParser.js              ├─ optimizerScheduler.js  定时分析  │
│  ├─ ruleTemplates.js           └─ optimizerInternal.js   防递归   │
│  ├─ ruleInduction.js                                           │
│  ├─ probes.js                                                   │
│  ├─ comboGenerator.js                                           │
│  ├─ capabilityScore.js                                          │
│  └─ providerAliases.js  → re-export 引擎版本                     │
└─────────────────────────────────────────────────────────────────┘
                              ↓ 纯函数调用（无 DB / 无网络）
┌─────────────────────────────────────────────────────────────────┐
│                     引擎层（open-sse/，白名单）                    │
│                                                                  │
│  services/                                                       │
│  ├─ optimizerPolicy.js          策略引擎（纯函数）                 │
│  ├─ modelRateLimitCooldown.js   供应商级实时冷却表                │
│  ├─ optimizerProviderAliases.js  canonicalProviderId 归一化       │
│  ├─ prefilterTrace.js          前置过滤可观测性                   │
│  └─ combo.js                   handleComboChat 主循环            │
└─────────────────────────────────────────────────────────────────┘
```

---

## 4. 核心子系统设计

### 4.1 供应商级实时限流冷却

**文件**：`open-sse/services/modelRateLimitCooldown.js`（白名单）

#### 设计思想

冷却键是**供应商**，不是模型。同一供应商的所有模型共享一个冷却窗口。理由：
- 大多数供应商的限流是**账号级**的，不是模型级
- 如果按模型冷却，同一供应商的另一个模型很可能也会被限流，浪费 fallback 机会
- 简化状态管理：40+ 供应商各一条记录，Map 大小可控

#### 数据结构

```js
// 进程内全局单例
const STATE_KEY = Symbol.for("10router.providerRateLimitCooldown.v2");

records: Map<providerId, record>

record = {
  provider,              // canonical provider id
  lastModel,             // 最后触发限流的模型
  lastRateLimitAt,       // 时间戳
  lastRetryAfterMs,      // 本次生效的 Retry-After（封顶后）
  rawRetryAfterMs,       // 上游原始 Retry-After（未封顶），监控字段
  retryAfterTruncated,   // 是否被封顶截断
  lastCategory,          // 错误类别：short_rate_limit / quota_exhausted / transport / auth_or_forbidden / server_error
  consecutive,           // 连续次数（跨冷却窗口递增，MAX=10 封顶）
  cooldownMs,            // 本次生效时长
  expiresAt,             // 截止时间（真正用来 skip 候选）
  source,                // "retry_after" | "account_lock_until" | "account_lock" | "backoff"
  lastSuccessAt,         // 最后一次成功时间
}
```

#### 默认策略

```js
DEFAULT_MODEL_RATE_LIMIT_POLICY = {
  enabled: true,
  respectRetryAfter: true,
  baseSeconds: 30,           // 指数退避起点（原为 60s，迭代中降低）
  maxSeconds: 86400,         // 单日封顶
  retryAfterMaxSeconds: 900, // 上游 Retry-After 绝对封顶（15 分钟）
  backoffMultiplier: 2,
  allowAllCoolingFallback: false,
}
```

#### 冷却时长计算（优先级覆盖链）

```
1. Retry-After 头/正文（已封到 retryAfterMaxSeconds=900s，+250ms 抖动）
   ↓ source="retry_after"
2. 账号锁绝对时长（auth 层解析的 resetsAtMs，不走 900s 封顶，走 maxSeconds=86400s）
   ↓ source="account_lock_until"
3. 账号锁相对时长（auth 层 fallbackMs）
   ↓ source="account_lock"
4. 指数退避（baseSeconds × 2^(consecutive-1)）
   ↓ source="backoff"
```

关键代码逻辑：

```js
// 原始 Retry-After（未封顶），仅留存做监控
const rawExplicitMs = policy.respectRetryAfter
  ? Math.max(extractRateLimitHeaderMs(headers, now), extractRateLimitBodyMs(body, errorText, now))
  : 0;

// 已封顶的 explicitMs：先过 retryAfterMaxSeconds
let explicitMs = rawExplicitMs > 0
  ? Math.min(rawExplicitMs, policy.retryAfterMaxSeconds * 1000)
  : 0;

// 账号锁绝对时长也走封顶（但封顶值不同——maxSeconds 而非 retryAfterMaxSeconds）
const explicitUntilMs = Number(details.explicitUntilMs) || 0;
if (explicitUntilMs > now) {
  explicitMs = Math.max(explicitMs, Math.min(
    explicitUntilMs - now,
    policy.maxSeconds * 1000  // 账号锁封顶更宽
  ));
}

// 优先级覆盖（不是 Math.max 取最大！）
// 之前是 Math.max，导致短信号永远被长退避盖过
const source = explicitMs > 0
  ? "retry_after"
  : lockFallbackMs > 0
    ? "account_lock"
    : "backoff";
```

#### 截断护栏：短信号截断长冷却

新信号能截断上一次长冷却的条件：

```js
const hasExplicitSignal = explicitMs > 0 || lockFallbackMs > 0;  // 非 backoff
const latestCategory = details.category;
const prevCategory = previous?.lastCategory;
const crossCategory = prevCategory && latestCategory && prevCategory !== latestCategory;

// 三种不截断的场景：
// 1. 纯指数退避（无线索信号）
// 2. 跨类别（rate_limit ↔ quota 正交，互不相扰）
// 3. 重复 429（同模型同状态 5s 内合并，dedupeMs）

const canTruncate = hasExplicitSignal
  && now + cooldownMs < prevUntil        // 新冷却确实更短
  && !crossCategory;                      // 跨类别一律不截断

expiresAt = canTruncate
  ? now + cooldownMs                               // 截断生效
  : Math.max(now + cooldownMs, prevUntil);         // 延长或保持
expiresAt = Math.min(expiresAt, now + maxSeconds * 1000);  // 单日封顶
```

#### 冷却读取（combo.js 里每个 batch 先过这一关）

```js
const { available, cooling, allCooling } = inspectModelRateLimits(candidates, policy);

if (allCooling && !allowAllCoolingFallback) {
  // 全部冷却 = 直接本地 429 响应，不上游
  return buildRateLimitCoolingResponse(cooling);
}
```

#### 并发与部署语义

| 场景 | 语义 |
|---|---|
| 单进程 JS 事件循环 | 串行，无竞态。两次 recordModelRateLimit 先后调用，第二次总能看到第一次写入的 record |
| 多 worker 部署 | **不共享**。每个 worker 各有独立冷却表，可能出现 worker 1 已冷却、worker 2 还在放行 |
| 多台机器部署 | 同上，不共享。一台机器 429 不会让另一台机器冷却 |

**当前推荐**：单进程 custom-server（不是 next 多 worker 模式）。未来可以考虑 Redis 冷却表，但需要引入新依赖。

---

### 4.2 历史日志扫描与建议生成

> **⚠️ 已重构**：本节的 `historyAdvisor.js`（含 `analyzer.js` / `analysisService.js` / `api/optimizer/history`）已被移除，替换为 `src/lib/optimizer/coldStartJob.js` 冷启动 job（用户手动触发，选时间窗口 → 归档+缓冲去重 → 模板优先 → AI 归纳 → 回放验证 → 落库规则）。下文保留为设计沿革记录。

#### 设计思想

从**实际运行日志**里提炼供应商/模型的异常信号，生成"可解释、可编辑、默认停用"的策略建议。和实时冷却不同，历史分析关注的是**趋势**，不是单次事件。

#### 双通道日志源

```
scanHistoryStrategy({
  days: 3 | hours: 4 | hours: 8 | ...,
  logDir: "...",          // custom-server 写入的归档目录（按天文件）
  liveLines: [...],       // dev 模式下没有归档时，从 consoleLogBuffer 读取
  generatedAt: now,       // 扫描时间——整条 recent 窗口的锚点（永远用这个！）
})
```

**归档 + 实时缓冲去重**（custom-server 下同一条 console 行同时进缓冲和归档）：

```js
// 有今天的归档文件 → 读归档，不再读缓冲（按天粗粒度去重）
// 没有今天的归档文件 → 读完整缓冲（dev 模式或刚启动）
let liveLines = null;
try {
  const todayFile = path.join(logDir, `app-${todayISO}.log`);
  await fs.access(todayFile);
} catch {
  liveLines = getConsoleLogEntries(2000).map((e) => e.line);
}
```

#### 历史分析数据流

```
归档文件 + 实时缓冲
    ↓ parseLogSnapshot() × N
events[]  ← 每条事件有 {provider, model, category, status, timestamp, signature}
    ↓ addParsedDay() → modelMap: key → bucket
跨天聚合桶 bucket {
  key, provider, model,
  count, categoryCounts, statuses,
  firstSeen, lastSeen, lastSignalAt,
  categoryMinutes: { category → { "YYYY-MM-DDTHH:mm": count } }
}
    ↓ buildHistoryStrategy(comboMembers, generatedAt, hours/days)
遍历组合成员 → 查桶（精确键 / 别名归一化 / 裸模型 / 供应商级 provider:<id> 回退）
    ↓ chooseRecommendation(metrics, recent, options)
阈值匹配 → 生成供应商级 rule：
  { name, enabled:false, action, provider, weight, priority:100,
    source:"history", reason, evidence:{metrics, recent, windowHours/Days} }
```

#### 供应商级 429 归桶

日志 `❌ loomy [429]: 模型服务当前繁忙` 只有 provider、没有 model。

```js
// 旧逻辑：没有 model 直接跳过 → 整条信号丢了
// 新逻辑：归入 provider:<id> 键
if (!event.model && !key.startsWith("provider:")) key = `provider:${provider}`;

// buildHistoryStrategy 里遍历组合成员时：
// 精确键 → 别名归一化 → 裸模型匹配 → 最后回退到 provider:<id> 桶
```

#### 建议阈值表

| 条件 | 动作 | 权重 | 说明 |
|---|---|---|---|
| quotas > 0 | avoid | 70 | 额度耗尽优先降权 |
| authErrors ≥ 3 | observe | — | 观察授权失败 |
| transportErrors ≥ 3 | observe | — | 观察网络错误 |
| shortLocks ≥ 3 | avoid | 35~50 | 瞬时繁忙较多 |
| rateLimits + queues ≥ 3 | avoid | 35~70 | 限流多 |
| serverErrors ≥ 3 | avoid | 30~50 | 服务端错误多 |
| totalSignals ≥ 8 && recent = 0 | observe | — | "历史异常未复现"（**仅 days 窗口**） |

"历史未复现"规则只在 days 模式启用——hours 窗口启用会因为归档停更时看到"几天前有问题、最近 N 小时没信号"，和用户选短窗口的直觉完全脱节。

#### 关键 Bug 修复（迭代中）

| Bug | 根因 | 修法 |
|---|---|---|
| 小时窗口全空 | cutoffMinute 把整个归档筛光 | 移除预过滤，recent 窗口由 buildHistoryStrategy 计算 |
| recent 锚定错位 | 锚定归档里最新时间戳 | 永远锚定 generatedAt（用户扫描瞬间） |
| 供应商级 429 丢失 | !event.model 直接跳过 | 归入 provider:<id> 桶 |
| 归档+缓冲重复计数 | 同一条行被两边同时读取 | 按天粗粒度去重 |
| hours 窗口出"历史未复现" | 全量归档 metrics 在短窗口里误导 | hours 模式跳过全量历史规则 |

---

### 4.3 请求前策略引擎（optimizerPolicy.js）

**文件**：`open-sse/services/optimizerPolicy.js`（白名单）

#### 设计原则

- **纯函数**：只接收候选数组 + 配置快照，返回重排后的候选。不碰 DB、不做网络 I/O。
- **稳定排序**：分数相同时保持原始顺序。
- **不删除候选**：所有排除都是后置（放到 fallback 尾部），fallback 永远完整。

#### 输入/输出

```js
const result = applyOptimizerPolicy(
  ["providerA/model1", "providerB/model2", "providerC/model3"],
  {
    enabled: true,
    actions: [ ... ],         // 活动动作（pause_model / reorder_model / add_model）
    assessments: [ ... ],     // 能力评估记录
    rules: [ ... ],           // 用户声明式规则（prefer / avoid / exclude / observe）
    targetCapability: "vision", // 请求需要的模态
    kind: "combo" | "adapter",
    comboName: "default",
    comboAuthorized: true,
    adapterModels: [ ... ],   // 组合中追加的适配器模型
  }
);

// result = {
//   models: [...],       // 重排后全集（保持稳定排序）
//   primary: [...],      // 首选（前 N 个）
//   fallback: [...],     // 完整兜底顺序
//   excluded: [...],     // 被完全排除的
//   changed: boolean,
//   reason: "disabled" | "empty_unique" | ...,
// }
```

#### 评分模型（`scoreCandidate`）

```js
score = pausePenalty           // 暂停模型：+10000（大罚分，绝对后置）
      + reorderAdjustment      // AI 重排 priority：-0~-100
      + ruleAdjustment         // 用户规则 prefer(-weight) / avoid(+weight)
      + capabilityBonus        // 实测能力通过：-80（仅 probe 来源）
      + capabilityPenalty      // 实测能力失败/不支持：+120
      + healthPenalty          // 流量成功率 < 70%：+最多90
      + latencyPenalty        // 延迟：+最多40
      + originalIndex * 0.001  // 原始顺序（小权重，稳定排序兜底）
```

#### 规则匹配（provider 级 schema）

```js
// rule 示例（纯 provider 级）
rule = {
  id, name,
  enabled: true,
  action: "avoid" | "prefer" | "exclude" | "excludeAll" | "observe" | "rateLimit",
  provider: "qoder-cn",    // ← 纯 provider id，不再有 models[] 数组
  capabilities: ["vision"], // 可选：只对特定能力请求生效
  weight: 70,
  priority: 100,
  // rateLimit 专属：
  cooldownSeconds: 1800,
  rateLimitSource: "history",
  activeRateLimitUntil: "2026-12-17T10:00:00Z",  // 运行时注入的实时冷却到期时间
}
```

**向后兼容**：旧版本带 `rule.models = ["qoder-cn/modelX"]` 的规则，自动从 `models[0]` 提取 provider。

#### 上下文感知（`actionMatchesContext`）

```js
// 动作只在其授权范围内生效：
// - 组合动作 → 只影响授权组合的原成员，不影响追加的适配器模型
// - 适配器动作 → 只影响独立适配器或组合中追加的适配器候选
// - 未声明作用域的旧记录 → 只用于适配器候选

if (action.comboName || action.scope === "combo") {
  return context.kind === "combo"
    && !isAdapter
    && action.comboName === context.comboName;
}
```

#### 两种排除的区别

| 类型 | 首选 | Fallback 尾部 | 恢复 |
|---|---|---|---|
| 临时暂停（pause_model 动作） | 后置 | 保留 | 手动解除 |
| 用户排除（exclude 规则） | 后置 | 保留 | 关闭规则 |
| 完全排除（excludeAll 规则） | 移除 | 移除 | 关闭规则 |
| 限流排除（rateLimit 规则） | 移除 | 移除 | 到期自动恢复 |

---

### 4.4 路由主循环（handleComboChat）

**文件**：`open-sse/services/combo.js`（白名单）

#### 决策顺序（调用链）

```
handleComboChat(models, optimizerDeferredModels, modelRateLimitPolicy)
    │
    ├─ ① 会话轮询计划（plan.order）或普通轮转
    │
    ├─ ② deferOptimizerModels()     ← 优化器后置生效
    │
    ├─ ③ detectRequiredCapabilities() + reorderByCapabilities()
    │                                 ← 硬能力优先（vision/pdf/audioInput/videoInput）
    │
    ├─ ④ transport breaker 后置
    │
    └─ ⑤ 主循环
         for model of candidates:
           ├─ inspectModelRateLimits()  ← 实时冷却跳过
           ├─ handleSingleModel()
           │   ├─ 2xx → recordModelRateLimitSuccess() → 返回
           │   ├─ 空响应 → gateResponse() → retryOnEmpty 限制内 fallback
           │   ├─ 429 → recordModelRateLimit() → 写入供应商冷却表 → continue
           │   ├─ 401/403 → accountFallback.checkFallbackError()
           │   │   ├─ 可 fallback → 切账号重试
           │   │   └─ 不可 → continue 下一个模型
           │   └─ 其他错误 → 判断后 continue 或返回
           └─ finishTrace() ← 记录结果
```

#### 硬能力匹配（`HARD_CAPS` vs 软能力）

```js
const HARD_CAPS = new Set(["vision", "pdf", "audioInput", "videoInput"]);
// 硬能力缺失 → 请求数据会被 strip（比如图片被剥离），必须优先
// 软能力（search、reasoning）缺失 → 只是功能降级，不阻塞
```

#### 空响应护栏（Issue #10）

部分供应商用**成功的 SSE 流 + 零 content tokens** 作为内容安全杀。如果只看 `result.ok`（HTTP 200），客户端会收到空白回答。

```js
// retryOnEmpty=true 且有 fallback 时：
const gate = await gateResponse(result);
if (gate.action === "retry" && emptyRetries < retryOnEmptyLimit /* 默认 2 */) {
  emptyRetries++;
  continue;  // 切下一个模型
}
// 最后一个模型不走这个护栏：空回答胜过 synthetic 5xx
```

**注意**：护栏只对 SSE/JSON 响应体生效（`isGateableContent`），二进制 payload（音频、图片）不做 buffer/rewrap。

---

### 4.5 前置过滤可观测性（prefilterTrace.js）

**文件**：`open-sse/services/prefilterTrace.js`（白名单）

#### 设计目标

把一次请求的候选裁剪、冷却与最终去向汇总成一段**中文摘要日志**，方便运行时排查。只新增 `[PREFILTER]` 日志行，不修改既有格式。

#### 状态管理

```js
const STATE_KEY = Symbol.for("10router.prefilterTrace.v1");
MAX_PREFILTER_TRACES = 50;   // 环形缓冲上限
OPEN_TRACE_TTL_MS = 10min;   // 超时未完成的 trace 清理
```

#### 典型日志输出

```
[PREFILTER] req=p3abc combo=default kind=combo 
  模型：5 个候选 → 3 个可用；
  冷却：openrouter 到 14:23:05（429）| loomy 到 14:25:30（quota_exhausted）；
  首选：qoder-cn/thinking-v1；
  备选：qwenwork-cn/turbo；
  跳过：openrouter/omni（冷却中，152s 后恢复）、loomy/flash（冷却中，276s 后恢复）；
  尝试：第 1 次 qoder-cn/thinking-v1 → 200；
  结果：第 1 个模型 qoder-cn/thinking-v1 成功（200）
```

---

## 5. 供应商别名归一化

**文件**：`open-sse/services/optimizerProviderAliases.js`（白名单）

#### 设计思想

日志里用 registry id（`qoder-cn`），组合 UI 里可能用 `uiAlias`（`Qoder CN`），用户输入可能用 `qdc`。所有涉及供应商标识的入口统一过 `canonicalProviderId(raw)`。

```js
// 模块加载时从 PROVIDERS registry 构建别名表
for (const provider of REGISTRY) {
  for (const value of [provider.id, provider.alias, provider.uiAlias, ...provider.aliases]) {
    ALIAS_TO_ID.set(value.trim().toLowerCase(), provider.id);
  }
}

export function canonicalProviderId(value) {
  const normalized = value.trim().toLowerCase();
  return ALIAS_TO_ID.get(normalized) || normalized;  // 未知原值保留小写
}

export function canonicalModelIdentity(model) {
  // "openrouter/gpt-4o" → { provider: "openrouter", name: "gpt-4o", id: "openrouter/gpt-4o" }
  // "qoder-cn" → { provider: "qoder-cn", name: "", id: "qoder-cn" }  ← 供应商级引用
}
```

**宿主层**：`src/lib/optimizer/providerAliases.js` 直接 re-export 引擎版本，消除漂移。

```js
// src/lib/optimizer/providerAliases.js（宿主层）
export { canonicalProviderId, canonicalModelIdentity, modelMatchesReference } from "open-sse/services/optimizerProviderAliases.js";
```

---

## 6. 引擎/宿主边界约束

### 6.1 白名单机制

`open-sse/` 是与供应商无关的纯引擎。相对 `origin/main`，只允许以下 8 个文件有差异：

```
open-sse/services/optimizerPolicy.js
open-sse/services/optimizerProviderAliases.js
open-sse/services/modelRateLimitCooldown.js
open-sse/services/prefilterTrace.js
open-sse/services/combo.js
open-sse/executors/traeQuery.js          ← Trae 会话修复（定向例外）
open-sse/executors/traeToolProtocol.js    ← Trae 工具协议修复
open-sse/config/traeConfig.js             ← 常量来源
```

判定命令：`git diff --name-only origin/main...HEAD -- open-sse`

白名单外任何文件改动必须：
1. 先出书面方案（改哪个文件、改什么、为什么）
2. 说明为什么不能在 `src/sse` 宿主层做
3. 经用户确认后才可提交

### 6.2 分层职责

| 层 | 能做 | 不能做 |
|---|---|---|
| 引擎（open-sse） | 纯函数计算、进程内内存表、供应商别名归一化 | 碰 DB、读文件、发起网络请求、依赖 src 层 |
| 宿主（src） | DB 读写、日志解析、AI 建议生成、UI 状态、后台刷新 | 修改引擎层白名单外的文件 |

### 6.3 引擎必须独立可测试

所有引擎层模块必须能在不初始化 SQLite、不加载任何 src 模块的前提下运行：

```bash
# 纯策略测试：不触发 DB 初始化
cd tests && npx vitest run unit/optimizer-rate-limit-cooldown.test.js
         unit/optimizer-prefilter-trace.test.js
         unit/optimizer-log-parser.test.js
```

---

## 7. 已知限制与开放问题

### 7.1 架构限制

| # | 限制 | 说明 |
|---|---|---|
| L1 | 冷却表进程内，不跨 worker/实例共享 | 推荐单进程 custom-server；多实例部署时各实例独立冷却 |
| L2 | Retry-After 封顶值是全局 900s | 不按 category 区分（429 vs quota_exhausted 的典型值差别很大） |
| L3 | baseSeconds 全局 30s | 不按 provider 区分（CodeBuddy 可能需要更温和、Loomy 可能更激进） |
| L4 | 能力识别只看当前 user turn | 历史对话中的图片不会让路由优先选 vision 模型（正确行为，但可能让用户困惑） |
| L5 | 规则命中统计进程内，重启丢失 | 面板上 "observe 命中 N 次" 只在进程存活期间有意义 |

### 7.2 开放设计决策

| # | 问题 | 当前状态 |
|---|---|---|
| O1 | Retry-After 封顶是否该按 category 区分 | 429 通常几秒到几分钟，quota_exhausted 常带 1h+ 重置窗口，统一 900s 可能让 quota 类过早重试 |
| O2 | 跨类别一律不截断是否过于保守 | 当前不同 category（rate_limit ↔ quota）互不相扰。是否应该有优先级覆盖？ |
| O3 | allowAllCoolingFallback=false | 全部冷却时直接 429。要不要在某些场景（非 429、特定 provider）打开？ |
| O4 | 是否需要按 provider 调优冷却参数 | 全局 baseSeconds/retryAfterMax 不区分供应商 |
| O5 | future：Redis 冷却表 | 多 worker/多实例共享冷却状态的正确方案 |

---

## 8. 评审建议重点关注

### 8.1 冷却计算核心（modelRateLimitCooldown.js）

- 优先级覆盖链（非 Math.max）是否正确？短信号不会被长退避盖过？
- 截断护栏的三种不截断场景是否覆盖了所有应保守的情况？
- Retry-After 封顶 900s 是否合理？对 quota_exhausted 场景是否需要单独对待？
- `+250ms` 抖动独立于封顶值是否正确？

### 8.2 历史分析（historyAdvisor.js，已重构为 coldStartJob.js）

- recent 窗口锚定 generatedAt（而非归档时间戳）的语义是否清晰？
- hours 窗口跳过全量历史规则的边界是否正确？
- 归档+缓冲去重的"按天粗粒度"方案是否会丢失 crash 重启后的部分信号？
- 供应商级 429 归桶 → provider:<id> 桶 → 组合成员回退映射的链路是否完整？

### 8.3 策略引擎（optimizerPolicy.js）

- provider 级 schema 是否完整覆盖了原 models[] 数组的所有使用场景？
- 向后兼容的自动提取逻辑是否有遗漏？
- 规则匹配的上下文感知（combo vs adapter 作用域）是否正确？
- 评分模型中 pausePenalty=10000 是否会导致暂停模型永远无法参与 fallback？（暂停是"后置到 fallback 尾部"，不是完全移除）

### 8.4 边界与约束

- 白名单文件内的改动是否最小化？有无顺手重排/格式化？
- 引擎层是否有任何对 src/ 的隐式依赖？（检查 `open-sse/` 内所有 import）
- 宿主层 providerAliases.js 是否真的只 re-export、没有独立维护？

### 8.5 并发与部署

- 单进程内 `recordModelRateLimit` 的 JS 事件循环串行保证是否足够？
- 多 worker 场景下冷却表不一致是否有文档化的行为说明？
- 成功清零 `consecutive` 但**不清零 `expiresAt`** 的语义是否正确？（冷却窗口到点自动过期，单次成功不能让供应商立刻恢复）

### 8.6 安全与健壮性

- `normalizeRateLimitProvider` 对无前缀别名的处理是否安全？
- 所有纯函数是否真的纯？有没有隐式读取全局状态以外的副作用？
- fail-open 约定：prefilterTrace、optimizerPolicy、modelRateLimitCooldown 出错时不应阻塞主路由

---

## 9. 关键文件索引

### 引擎层（open-sse/，白名单内）

| 文件 | 行数（约） | 作用 |
|---|---|---|
| `services/combo.js` | 700+ | 组合 fallback 主循环，冷却跳过、能力重排、transport breaker、空响应护栏 |
| `services/modelRateLimitCooldown.js` | 350+ | 供应商级实时冷却表，Retry-After 解析、优先级覆盖链、截断护栏 |
| `services/optimizerPolicy.js` | 400+ | 纯函数策略引擎，动作映射、评分模型、规则匹配、候选重排 |
| `services/optimizerProviderAliases.js` | 50 | canonicalProviderId 归一化，模型身份拆分 |
| `services/prefilterTrace.js` | 250 | 前置过滤解释，环形缓冲，中文摘要日志 |

### 宿主层（src/）

| 文件 | 作用 |
|---|---|
| `sse/services/optimizerRuntime.js` | DB 快照刷新（后台 Promise），请求侧同步读取 |
| `lib/optimizer/coldStartJob.js` | 冷启动历史分析 job：事件收集 → 签名聚合 → 模板/AI 归纳 → 回放验证 → 落库 |
| `lib/optimizer/logParser.js` | 日志行 → 事件，类别分类，脱敏 |
| `lib/optimizer/ruleTemplates.js` | 确定性规则模板（AI 之前的默认归因） |
| `lib/optimizer/ruleInduction.js` | AI 归纳的提示词构造与受限 JSON 解析/校验 |
| `lib/optimizer/ruleEngine.js` | 规则匹配引擎（宿主侧装配，规则快照注入引擎层） |
| `lib/optimizer/l2Ranking.js` | L2 排序：能力档优先 → 分差 → busyness tie-break |
| `lib/optimizer/probes.js` | 串行限量可达性探针 |
| `lib/optimizer/comboGenerator.js` | 按分数生成组合 |
| `app/api/optimizer/rules/jobs/route.js` | 冷启动历史分析 job 触发（POST） |
| `app/api/optimizer/rate-limits/route.js` | 冷却状态暴露给面板（含 rawRetryAfterMs、retryAfterTruncated） |

### 测试文件（tests/unit/）

| 文件 | 用例数 | 覆盖 |
|---|---|---|
| `optimizer-rate-limit-cooldown.test.js` | 19 | Retry-After 封顶、优先级覆盖、截断护栏、连续计数、跨窗口 |
| `optimizer-cold-start-job.test.js` | — | 冷启动 job 事件收集、窗口过滤、回放排除 |
| `optimizer-review-ai-induction-gate.test.js` | — | AI 归纳闸门与回放验证 |
| `optimizer-rule-engine.test.js` | — | 规则匹配与动作决策 |
| `optimizer-rule-lifecycle.test.js` | — | 规则 TTL/衰减/归档生命周期 |
| `optimizer-l2-ranking-p2.test.js` | — | L2 排序与 tie-break |
| `swrr-optimizer.test.js` | — | SWRR 档位内重排与降级 |
| `optimizer-prefilter-trace.test.js` | — | trace 生命周期、摘要格式化 |
| `optimizer-runtime-ratelimit-gate.test.js` | — | 冷却面板 Gate 接口 |
| `optimizer-routing-fallback.test.js` | — | 冷却与路由 fallback 交互 |
| `provider-cooldown-from-account-lock.test.js` | — | 账号锁 → 供应商级冷却同步 |
| `optimizer-api-contract.test.js` | — | 对外冷却状态 API 合同 |
| `optimizer-log-parser.test.js` | — | 日志事件提取与分类 |
| `optimizer-routing.test.js` | — | 端到端路由策略 |

### 设计文档

| 文件 | 内容 |
|---|---|
| `docs/zh-CN/ARCHITECTURE.md` | 完整系统架构 |
| `docs/zh-CN/archive/rate-limit-and-history-advisor-design.md` | 限流冷却 + 历史分析的技术方案（含评审关注点） |
| `docs/zh-CN/combo-router-decision-technical-report.md` | fusion/router 模式技术报告 |
| `docs/plans/OPT-001-auto-optimizer/plan.md` | 优化模块原始开发计划 |

---

## 附录 A：快速复现（对评审者）

```bash
# 克隆并切分支
git clone https://github.com/jy02534655/10router.git && cd 10router
git fetch origin local/optimizer-v1.8.7 && git checkout FETCH_HEAD

# 跑测试
cd tests && npx vitest run unit/optimizer-rate-limit-cooldown.test.js \
         unit/optimizer-history-advisor.test.js \
         unit/optimizer-prefilter-trace.test.js \
         unit/optimizer-routing-fallback.test.js

# 边界检查
cd .. && npm run check:open-sse   # 非 0 退出 = 白名单外有改动

# 启动（不写归档，历史全靠 console buffer）
npm run dev

# 或 custom-server（写归档）
npm run custom-server
```

关键 grep 定位：

```bash
# P1/P2: canonicalProviderId 别名归一化
grep -rn "canonicalProviderId" open-sse/services/optimizerProviderAliases.js

# A/B/C + 评审补充：冷却计算核心
grep -n "retryAfterMaxSeconds\|hasExplicitSignal\|crossCategory\|retryAfterTruncated\|rawRetryAfterMs" open-sse/services/modelRateLimitCooldown.js

# 截断护栏
grep -n "canTruncate\|prevUntil" open-sse/services/modelRateLimitCooldown.js

# recent 锚定 generatedAt（现行实现：coldStartJob 事件窗口过滤）
grep -n "cutoffMs\|nowMs" src/lib/optimizer/coldStartJob.js

# 归档缓冲去重（现行实现：coldStartJob 读取归档 + 实时缓冲）
grep -n "liveLines\|stampLiveLogLines" src/lib/optimizer/coldStartJob.js

# 引擎层有没有 import src/
cd open-sse && grep -rn "from.*src\|from.*@/" .
```

---

## 附录 B：线上问题到修复的映射

| 现象 | 根因 | 修复 | Commit |
|---|---|---|---|
| 屏蔽了 qwenwork 但 qwenwork-cn 仍显示 | 屏蔽集合和候选用不同 id | 统一 canonicalProviderId | 79839342 |
| Retry-After: 1800 → 冷却 1801s | 无封顶 | 封到 900s | 84caf87d |
| 短 Retry-After 无法截断长冷却 | 旧逻辑只延长不截断 | 新增 canTruncate 判定 | 84caf87d |
| 跨类别 rate_limit 截断 quota 长窗口 | 无护栏 | crossCategory 一律不截断 | e038ef20 |
| hours 窗口全空 | cutoffMinute 预过滤筛光归档 | 移除预过滤，recent 锚定 generatedAt | aea2b115 |
| recent 窗口锚定归档时间戳 | 锚点错误 | 永远用 generatedAt | aea2b115 |
| hours 窗口出"历史未复现"误导 | 全量历史规则在短窗口启用 | hours 模式跳过全量历史规则 | 第三轮修复 |
| archive+buffer 重复计数 | 同一条行两边都读 | 按天粗粒度去重 | e038ef20 |
| 字段名 bug 导致 quota 护栏完全失效 | `.category` vs `.lastCategory` | 统一用 `.lastCategory` | e038ef20 |

---

> **评审反馈请直接在本文档上标记**，或按「8. 评审建议重点关注」的六个维度给出结构化意见。如有具体文件/行号引用，请使用 `file:///` 绝对路径链接。
