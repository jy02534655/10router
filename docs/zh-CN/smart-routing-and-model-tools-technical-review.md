# 10Router 智能路由与模型工具 — 技术说明（供外部 AI 评审）

> **分支**：`local/optimizer-remove-teleagent-v1.8.8`
> **评审基线提交**：`ebd3f47b`（全链路模型繁忙度与 200 业务错误归类冷却）、`9fb16f46`、`1b0d6153`（繁忙圆点 + 多语言词条）
> **代码边界**：`open-sse/` 供应商无关引擎（白名单 41 文件，当前相对 `origin/main` 实际差异 42 个文件，含豁免的 `open-sse/AGENTS.md`）+ `src/` 宿主
> **语言栈**：纯 JavaScript ESM，无 TypeScript；`@/*` → `src/*`
> **读者定位**：外部 AI 评审者。不需要运行项目即可评审设计质量、找漏洞、判断方案合理性。

---

## 0. 摘要（TL;DR）

本文覆盖两个互相咬合的子系统：

| 子系统 | 位置 | 一句话职责 |
|---|---|---|
| **智能路由（Optimizer / 错误路由）** | `open-sse/services/{errorSignature,ruleMatcher,errorRouter}.js` + `src/sse/services/optimizerRuntime.js` | 把上游错误**结构化**成签名 → 匹配规则 → 决定「冷却哪个供应商/哪个模型、多久」 |
| **模型工具（Model Tools）** | `src/lib/optimizer/{modelBusyness,l2Ranking,l3Gate,capabilityScore,probes}.js` + `src/app/(dashboard)/dashboard/model-tools/` | 把模型能力评分、繁忙度、可达性探针变成**可视化 + 可路由**的信号 |

三条贯穿全文的设计红线：

1. **请求路径绝不调用 AI**。AI 只在后台异步归纳规则候选，且归纳结果必须经人工审核或回放验证才能上线。
2. **规则只用结构化条件**（`status` / `bodyContains` / `bodyNotContains` / `headerContains`），**禁止 AI 写裸正则**。正则由系统编译，AI 只输出关键词。
3. **所有错误路径 fail-open**。规则引擎抛异常时必须放行而不是阻断用户请求。

评审重点建议放在：§3.5（作用域判定）、§3.7（冷却时长的优先级链）、§4.4（繁忙度这个慢变量的语义）、§6（遗留问题与已知的「设计缺口」）。

---

## 1. 前因后果：我们要解决什么问题，以及怎么走到今天

### 1.1 原始问题

10Router 是自建 AI 网关，对外提供 OpenAI 兼容 REST。用户接入多家上游供应商（loomy、antigravity、codebuddy、kiro、mimo……），同一请求会在候选模型间回退。真实运行暴露了三类硬伤：

1. **上游一挂就整组被撞**。某供应商返回 429/502，系统并不知道「这个供应商刚刚失败了」，下一次请求照旧把它排在第一位。故障被放大成雪崩。
2. **错误语义被压扁**。上游错误正文里有关键信息：`retry after 2m 47s`、`quota exceeded`、`account disabled`、`model not found`…但系统只看到「HTTP 状态码 + 一坨文本」，无法区分「等 3 分钟就好」和「这个账号被封了 1 小时」。
3. **可用性差异无法反映到排序**。模型 A 稳定 99%，模型 B 每次都 429，但排序只看静态能力评分，繁忙模型照样排前面。

### 1.2 演进的三个阶段（对应提交历史）

```
阶段一：实时限流冷却（基础设施）
  └─ 只认 HTTP 429 + Retry-After
     问题：502/ECONNRESET 这类传输失败完全没被记录；401/403 配额耗尽被当成 429 短限流

阶段二：错误路由引擎（ebd3f47b 前）
  └─ 引入「错误签名」概念：把不同错误归一化成可比较的 key
     问题：签名稳定但没有决策机制，命中签名也不知道该干什么

阶段三：错误路由 + 规则引擎 + 繁忙度（ebd3f47b）
  └─ 签名 → 结构化规则匹配 → 冷却决策 → 写冷却表 → 反哺繁忙度慢变量
     └─ 模型工具侧：繁忙度以右上角圆点呈现（9fb16f46 / 1b0d6153）
```

### 1.3 一次真实的线上事件（本文档的触发场景）

用户在模型工具页面看到 loomy 供应商持续异常，日志片段：

```json
{
  "provider": "loomy",
  "status": 502,
  "errorText": "socket hang up / ECONNRESET",
  "stage": "template",
  "result": "rule_created",
  "reason": "template:tpl-transport-timeout"
}
```

这条日志暴露了三个问题，是后续几轮改动的直接来源：

1. `template:tpl-transport-timeout` 说明**传输类错误是被模板规则接住的**，不是自动分类器。模板是硬编码的，那 AI 归纳这条链路当时还没真正打通。
2. 502/ECONNRESET 属于 `transport` 类别，**不经过 `recordModelBusy` 的 events 统计**——它只写冷却表。结果：卡片右上角圆点是红的（冷却生效了），但 hover 提示显示「最近都是 0 次」（events 为空）。**指示与解释不一致**，这是典型的「慢变量与快信号不同源」问题。
3. 最初圆点用 Badge 组件渲染，带文字标签，在卡片右上角**把卡片布局挤变形**了。

修复过程（本文档 §4.5 展开）：圆点改为右上角绝对定位、hover 提示改为「冷却中优先显示剩余时长」、补齐三语词条。

---

## 2. 系统总体架构与边界约束

### 2.1 双层边界

```
┌──────────────────────────────────────────────────────────────┐
│ 宿主层  src/                                                 │
│  ├─ src/sse/handlers/chat.js          请求编排 + L3 门控      │
│  ├─ src/sse/services/optimizerRuntime.js  运行时快照 + 冷却   │
│  ├─ src/lib/optimizer/*                评分/排序/繁忙度/规则库 │
│  └─ src/app/(dashboard)/.../model-tools  可视化面板           │
└──────────────────────────┬───────────────────────────────────┘
                           │ 只通过「运行时注入」单向调用
                           │ runtime = { rules, cooldownConfigs, onResult, onSuccess }
┌──────────────────────────▼───────────────────────────────────┐
│ 引擎层  open-sse/  （供应商无关，可独立测试）                 │
│  ├─ errorSignature.js   错误归一化 + 分类器                  │
│  ├─ ruleMatcher.js      结构化规则匹配 + 冲突仲裁             │
│  ├─ errorRouter.js      规则求值 + 冷却决策                  │
│  ├─ modelRateLimitCooldown.js  冷却表（provider/model 双作用域）│
│  ├─ combo.js            组合回退主循环（调用 errorRouter）     │
│  └─ config/optimizerRules.js  TTL 常量唯一来源               │
└──────────────────────────────────────────────────────────────┘
```

**关键设计**：引擎层不认识数据库、不认识 `src/`。宿主通过 `optimizeCandidates` 返回的 `ruleEngine` 运行时对象**注入**规则快照、冷却覆盖和结果回调。引擎不反向依赖宿主。

### 2.2 白名单机制（硬约束）

`open-sse/` 相对 `origin/main` 只允许白名单内的文件有差异。白名单当前共 **41 个文件**（权威名单以 `scripts/check-open-sse-boundary.mjs` 的 `OPEN_SSE_WHITELIST` 为准，随版本演进）。与本文智能路由直接相关的核心文件：

```
open-sse/services/optimizerPolicy.js
open-sse/services/optimizerProviderAliases.js
open-sse/services/modelRateLimitCooldown.js
open-sse/services/prefilterTrace.js
open-sse/services/combo.js
open-sse/services/errorSignature.js
open-sse/services/ruleMatcher.js
open-sse/services/errorRouter.js
open-sse/config/optimizerRules.js
open-sse/config/errorConfig.js
```

提交闸门：`npm run check:open-sse`（等价 `git diff --name-only origin/main...HEAD -- open-sse`），白名单外文件出现在输出里即非 0 退出。

> **为什么这条约束对评审重要**：它意味着「错误路由」的核心算法必须写成**纯函数 + 注入式依赖**，不能偷懒直接读数据库。评审时请重点检查引擎层是否有任何 `src/` 反向依赖。

### 2.3 一次请求的完整生命周期

```
POST /v1/chat/completions
  │
  ├─ chat.js  解析能力需求（tools / vision / audio …）→ requestCapability 分组
  │
  ├─ optimizeCandidates(candidates, context)
  │    ├─ L0 前置过滤：额度耗尽供应商剔除 + 实时冷却剔除
  │    │     ├─ provider 级冷却 → 整组剔除
  │    │     ├─ model 级冷却   → 只剔除点名模型
  │    │     └─ 账号级 429 不整组剔除（有兄弟账号可用时保留候选）
  │    ├─ L2 加权排序：capability + cacheAffinity + health(含繁忙惩罚)
  │    └─ 输出 l2Ranking diagnostics（含每个候选的 score 与分项）
  │
  ├─ combo.js  组合回退主循环
  │    └─ 某成员失败 → evaluateRoutingError() → 写冷却表 → 换下一个成员
  │         └─ onResult 回调 → 宿主：记录繁忙信号 / 落未知签名 / 写日志
  │
  └─ 若策略为 router：evaluateL3Gate()
       ├─ gap >= margin 且无能力歧义 → 直接选 top1，**不调决策模型**
       └─ 否则只把 top-K 喂给决策模型
```

---

## 3. 智能路由：错误签名 → 规则匹配 → 冷却决策

### 3.1 错误签名归一化（`open-sse/services/errorSignature.js`）

**问题**：同一个供应商的同一个故障，每次错误正文都不一样（trace id、时间戳、耗时、重试次数都不同）。如果直接用原文当 key，规则永远命中不了。

**方案**：把可变部分替换成占位符，保留语义骨架。

```js
// 剥离错误文本中的变量部分，得到稳定的归一化文本。
export function normalizeErrorText(text) {
  // 非字符串输入返回空串。
  let value = pickText(text);
  // 统一小写，避免大小写差异导致签名分裂。
  value = value.toLowerCase();
  // 剥离 UUID。
  value = value.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>");
  // 剥离 ISO 时间戳（带或不带毫秒/时区）。
  value = value.replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, "<ts>");
  // 剥离 URL。
  value = value.replace(/https?:\/\/[^\s"']+/g, "<url>");
  // 剥离请求/追踪 ID 等键值对，保留键名。
  value = value.replace(/\b(req[_\-]?id|request[_\-]?id|trace[_\-]?id|session[_\-]?id|id)\s*[:=]\s*[a-z0-9\-_]+/g, "$1=<id>");
  // 剥离 10 到 13 位 epoch 时间戳。
  value = value.replace(/\b\d{10,13}\b/g, "<epoch>");
  // 先合并“2m 47s / 1h 5m”这类复合时长，避免拆成两个占位符。
  value = value.replace(/\b\d+(?:\.\d+)?\s*(?:h|hr|hrs|hours?|m|min|mins|minutes?)(?:\s+\d+(?:\.\d+)?\s*(?:m|min|mins|minutes?|s|sec|secs|seconds?))?\b/g, "<dur>");
  // 剥离带单位的时长（毫秒/秒/分钟/小时等，含 2m47s 这类简写）。
  value = value.replace(/\b\d+(?:\.\d+)?\s*(?:ms|msec|milliseconds?|s|sec|secs|seconds?|min|mins|minutes?|h|hr|hrs|hours?|m)\b/g, "<dur>");
  // 剥离中文时长文案中的数字（如“3 分钟后重试”）。
  value = value.replace(/(\d+(?:\.\d+)?)(?=\s*(?:毫秒|秒钟|秒|分钟|小时|天))/g, "<n>");
  // 剥离剩余纯数字。
  value = value.replace(/\b\d+\b/g, "<n>");
  // 压缩连续空白。
  value = value.replace(/\s+/g, " ").trim();
  // 截断到最大长度。
  return value.slice(0, SIGNATURE_MAX_LENGTH);
}
```

签名键格式：

```js
// 签名键 = 供应商 | 状态码 | 归一化文本。
const signature = `${providerCanonical}|${statusCode}|${textPart || "unknown"}`;
```

`normalizeErrorSignature` 同时返回**结构化抽取结果**，这是冷却时长计算的输入：

```js
return {
  signature,
  providerCanonical,
  status,
  normalizedText,
  extracted: {
    retryAfterMs,   // Retry-After 头 / body 字段 / 文案
    resetAtMs,      // 绝对恢复时间
    accountLockMs,  // 账号锁时长
  },
};
```

**`retryAfterMs` 的 5 级来源优先级**（`extractRetryAfterMs`）：

```
1. HTTP 头 Retry-After
2. body 字段 retry_after_ms / retry_after
3. 文案 "reset after 2m 47s"
4. 文案 "N 分钟后重试" / "N 秒后重试"
5. 0（无信号）
```

**边界细节**：epoch 秒 vs 毫秒用 `1e12` 阈值区分；HTTP 日期用 `Date.parse`。

### 3.2 候选模型点名（`extractModelFromError`）

冷却作用域（provider 级 vs model 级）判定完全依赖这一步。判定链：

```
a) 用候选集反查：错误文本里出现的候选模型 ID
b) body 字段精确匹配：body.model / body.model_id / error.model / error.model_id
c) 都不命中 → null → 回退 provider 作用域
```

匹配时用**边界断言**防止子串误命中：

```js
// 前后加负向前瞻/后顾，避免 "a" 命中 "rate" 这类误报。
const re = new RegExp(`(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])`, "i");
```

排序规则：`partLength desc → index asc → order asc`，即**优先匹配更长的完整模型 ID**（`gpt-4o-2024-11-20` 优先于 `gpt-4o`）。

### 3.3 结构化规则匹配（`open-sse/services/ruleMatcher.js`）

**核心约束：只支持四种结构化条件，不编译裸正则。**

```js
// 规则缺少 provider 或无法精确匹配供应商时直接不命中。
if (!rule || !rule.provider) return false;
// 供应商必须与事件的规范供应商完全一致。
if (rule.provider !== event?.providerCanonical) return false;
// status 数组必须包含事件状态码。
if (Array.isArray(match.status) && match.status.length) {
  const statuses = match.status.map((value) => Number(value));
  if (!statuses.includes(Number(event?.status))) return false;
}
// bodyContains 任一命中即可（OR 语义）。
if (Array.isArray(match.bodyContains) && match.bodyContains.length) {
  if (!match.bodyContains.some((kw) => text.includes(String(kw).toLowerCase()))) return false;
}
// bodyNotContains 命中任一即拒绝（NOT 语义）。
if (Array.isArray(match.bodyNotContains) && match.bodyNotContains.length) {
  if (match.bodyNotContains.some((kw) => text.includes(String(kw).toLowerCase()))) return false;
}
// headerContains 任一命中即可，支持 "key: value" 形式。
if (Array.isArray(match.headerContains) && match.headerContains.length) {
  if (!match.headerContains.some((needle) => headerIncludes(event?.headers, needle))) return false;
}
return true;
```

`headerIncludes` 的 "key: value" 解析：按第一个冒号拆分，名字走 `getHeaderValue` 精确取头，期望值为空时只要求头存在；没有冒号则退化为「序列化全部头做包含判断」。

**冲突仲裁**（`resolveBestRule`）：

```
优先级 user(1) > template(2) > cold_start/auto(3) > 其他(4)
同优先级 → confidence 降序 → hitCount 降序 → createdAt 升序
```

只取**最强一条**执行动作，其余记为 `conflicts`（仅 ID），**不叠加动作**。

> **评审点**：这是「最先命中者胜」而非「累积信任」模型。好处是行为可预测；代价是两条规则给出冲突动作时，弱的那条永远不生效，只能靠 `conflicts` 记录事后审计。

### 3.4 内置错误分类器（`autoClassifyError`）

规则没命中时的兜底。**顺序敏感，先匹配先返回**——这是本模块最容易埋 bug 的地方，评审时建议逐条核对顺序。

| # | 类别 | 判定条件（摘要） |
|---|---|---|
| 1 | `account_disabled` | 账号停用/封禁/永久 ban/非官方客户端 |
| 2 | `auth_or_forbidden` | unapproved channel / illegal api invocation / 渠道风控 |
| 3 | `no_credentials` | (404\|401) + 凭据缺失 |
| 4 | `quota_exhausted` | (402\|403) + quota/余额不足 |
| 5 | `quota_exhausted` | 任意状态码 + `quota exceeded` / 配额耗尽 |
| 6 | `queue` | `isqueued:true` / parallel_limit / 排队中 |
| 7 | `model_missing` | 404 + model not found / 模型不存在 |
| 8 | `transient_not_found` | 其余 404 |
| 9 | `short_rate_limit` | 429 |
| 10 | `auth_or_forbidden` | 401 / 403 |
| 11 | `null` | 兜底 |

第 1 条排在最前，是因为「账号被封」和「额度耗尽」的错误文案经常高度相似，先匹配更具体的那个。

### 3.5 冷却时长计算（`computeCooldownMs`）

**这是整个智能路由最关键的决策函数。** 优先级链：

```
账号锁绝对时长  >  上游明确信号 max(retryAfterMs, resetAtMs)  >  指数退避
```

```js
export function computeCooldownMs({ category, extracted = {}, config, attempt = 0, nowMs = Date.now() } = {}) {
  const base = config || getDefaultCooldownConfig(category);
  const maxMs = (Number(base.maxSeconds) || 0) * 1000;
  const retryCapMs = (Number(base.retryAfterMaxSeconds) || 0) * 1000;
  const baseMs = (Number(base.baseSeconds) || 0) * 1000;
  const multiplier = Number(base.backoffMultiplier) > 0 ? Number(base.backoffMultiplier) : 2;
  // 指数退避，受 maxMs 封顶。
  const backoffMs = Math.min(maxMs || baseMs, baseMs * multiplier ** Math.max(0, attempt));
  // 上游 Retry-After，按类别封顶。
  let retryRaw = Number(extracted.retryAfterMs) || 0;
  // account_disabled 例外：上游 Retry-After 若短于 baseMs（如 84s < 3600s），
  // 说明上游给的是账号层临时锁时长而非真正封禁时长，忽略它改用 base 兜底（1h）。
  if (category === "account_disabled" && retryRaw > 0 && retryRaw < baseMs) retryRaw = 0;
  const retryMs = retryRaw > 0 ? Math.min(retryRaw, retryCapMs || retryRaw) : 0;
  // 上游 resetAt 绝对时间与当前时间差，受 maxMs 封顶。
  const resetRaw = Number(extracted.resetAtMs) || 0;
  const resetDeltaMs = resetRaw > nowMs ? resetRaw - nowMs : 0;
  const resetMs = resetDeltaMs > 0 ? Math.min(resetDeltaMs, maxMs || resetDeltaMs) : 0;
  const upstreamMs = Math.max(retryMs, resetMs);
  // 账号锁绝对时长，优先级最高且不被上游短信号覆盖。
  const accountLockMs = Number(extracted.accountLockMs) || 0;
  if (accountLockMs > 0) {
    return { cooldownMs: Math.max(accountLockMs, upstreamMs), reason: upstreamMs > accountLockMs ? "account_lock+upstream" : "account_lock" };
  }
  if (upstreamMs > 0) {
    return { cooldownMs: upstreamMs, reason: retryMs >= resetMs ? "retry_after" : "reset_at" };
  }
  return { cooldownMs: backoffMs, reason: "exponential_backoff" };
}
```

**类别默认参数表**（`CATEGORY_COOLDOWN_DEFAULTS`）：

| 类别 | base | retryAfterMax | max | 说明 |
|---|---|---|---|---|
| `short_rate_limit` | 30s | 900s | 900s | 普通 429 |
| `quota_exhausted` | 60s | 24h | 24h | 配额耗尽，不被 900s 限流封顶截断 |
| `account_disabled` | 1h | 24h | 24h | 无上游信号时 1h 兜底 |
| `queue` | 30s | 60s | 120s | 排队限流，长 Retry-After 也压到 60s |
| `model_missing` | 6h | 24h | 24h | 配置态问题 |
| `transient_not_found` | 60s | 300s | 300s | 网关临时不可达 |
| `auth_or_forbidden` | 60s | 24h | 24h | 401/403 |
| `no_credentials` | 1h | 24h | 24h | 配置态，不自行恢复 |
| `transport` | 15s | 300s | 300s | 传输错误 |
| `server_error` | 15s | 600s | 600s | 5xx |
| `unknown` | 30s | 600s | 600s | 未知 |

全部 `backoffMultiplier: 2`。

> **评审点 ①**：类别 2「`quota_exhausted`」和类别 4「`account_disabled`」的 `retryAfterMaxSeconds` 是 24h，而 `short_rate_limit` 是 900s。这个差异是刻意的——通用 429 模板会把配额耗尽误归到短限流，类别封顶值提供了第一道防线，`AUTO_OVERRIDE_CATEGORIES` 提供第二道。
>
> **评审点 ②**：`account_disabled` 的「忽略短 Retry-After」是个 hack。它修的是真实场景（上游 84s 的 Retry-After 实际是账号层临时锁），但判据是 `retryRaw < baseMs` 这个数值比较，比较脆弱。

### 3.6 规则求值主流程（`evaluateRoutingError`）

```js
export function evaluateRoutingError(input = {}, runtime = null) {
  try {
    // 未启用规则运行时直接透传。
    if (!runtime || runtime.enabled === false) return null;
    const nowMs = Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    // 归一化错误签名与关键参数。
    const normalized = normalizeErrorSignature({ ...input, nowMs });
    // 读取候选集：优先调用方传入，否则仅当前模型，用于限定模型级 scope 的合法范围。
    const candidates = Array.isArray(input.candidates) && input.candidates.length
      ? input.candidates : (input.model ? [input.model] : []);
    const rules = Array.isArray(runtime.rules) ? runtime.rules : [];
    // 匹配并按冲突优先级取最强规则。
    const { rule, conflicts } = resolveBestRule(rules, { ...normalized, headers: input.headers });
    let decision = null;
    let cooldown = null;
    let cooldownScope = "provider";
    let cooldownModel = null;
    // 自动分类器结果：规则未命中时作为兜底，规则命中时用于更高严重度类别覆盖。
    const auto = autoClassifyError({ status: normalized.status, errorText: input.rawText ?? input.rawLine, body: input.body });
    if (rule) {
      /* ... 见下 ... */
    } else {
      /* 自动分类兜底分支 */
    }
    const result = { matched: Boolean(rule), rule: rule || null, decision, signature: normalized.signature, normalized, conflicts, cooldown };
    if (typeof runtime.onResult === "function") {
      try { runtime.onResult({ input, result }); } catch { /* 宿主回调失败忽略 */ }
    }
    return result;
  } catch (error) {
    // 读取/匹配异常也通知宿主一次未命中，让宿主可以立即异步解析。
    try {
      if (typeof runtime?.onResult === "function") {
        runtime.onResult({ input, result: { matched: false, rule: null, decision: null, failedOpen: true, error: error?.message || String(error) } });
      }
    } catch { /* 宿主回调失败不影响 fail-open */ }
    // fail-open：规则引擎任何异常都不阻塞主路由。
    return null;
  }
}
```

**规则命中分支的三个重要修正**：

```js
// 动作与类别；模型不存在的观察类规则升级为长冷却。
let action = rule.action || rule.type || "observe";
// 模型不存在属于配置态错误，需要阻止继续撞 404。
if (action === "observe" && auto && auto.category === "model_missing") action = "cooldown";
// 400 请求级错误（上下文超限/参数错误等）不做长冷却，除非自动分类识别出持久化类别。
if (action === "cooldown" && normalized.status === 400 && !(auto && PERSISTENT_400_CATEGORIES.has(auto.category))) action = "observe";
// 通用 429 模板可能把账号停用/额度耗尽等错误归到短限流，自动分类更具体时用其类别计算冷却。
const category = action === "cooldown" && auto && AUTO_OVERRIDE_CATEGORIES.has(auto.category)
  ? auto.category : (rule.category || "unknown");
```

**作用域判定在两条路径上完全一致**（规则路径 & 自动分类兜底路径共用同一段代码）：

```js
// 由引擎层统一判定作用域：错误文本/响应体点名候选模型时只冷却该模型。
const errorText = extractErrorText(input.body, input.rawText ?? input.rawLine ?? "");
// 在候选集内反查被点名的模型。
const extractedModel = extractModelFromError(errorText, input.body, candidates);
// 点名命中时降级为模型级冷却。
cooldownScope = extractedModel ? "model" : "provider";
cooldownModel = extractedModel;
// 决策上暴露作用域，便于日志与测试验证。
decision.scope = cooldownScope;
decision.model = extractedModel;
```

**`matched` 语义（易误解点）**：

```
matched = true   → 规则模板命中
matched = false  → 自动分类器兜底（decision 非空、autoClassified: true、cooldown 有值）
```

源码注释明确写了这个约定：

```js
// 组装结果。matched=true 表示规则模板命中；autoClassified 兜底时 matched 仍为 false，
// 但 decision 和 cooldown 有值——宿主 handleRuleEngineOutcome 已兼容 decision!=null 的情况。
```

宿主 `handleRuleEngineOutcome` 同时兼容两种：自动分类路径**不进未知队列、不调 AI**，直接记日志 + 写冷却。

### 3.7 规则生命周期：TTL、命名空间隔离、分段衰减退出

**TTL 常量唯一来源**（`open-sse/config/optimizerRules.js`，用户 2026-12-18 明确授权新增）：

```js
export const OPTIMIZER_RULE_TTL = Object.freeze({
  hourMs: 60 * 60 * 1000,
  dayMs: 24 * 60 * 60 * 1000,
  avoidDefaultMs: 24 * 60 * 60 * 1000,
  avoidMaxMs: 7 * 24 * 60 * 60 * 1000,
  lifetime: Object.freeze({
    auth_or_forbidden: { ttlMs: 24h, maxTtlMs: 7d },
    server_error:       { ttlMs: 24h, maxTtlMs: 7d },
    transport:          { ttlMs: 1h,  maxTtlMs: 24h },
    unknown:            { ttlMs: 24h, maxTtlMs: 7d },
    short_rate_limit:   { ttlMs: 15m, maxTtlMs: 15m },
    queue:              { ttlMs: 10m, maxTtlMs: 10m },
    quota_exhausted:    { ttlMs: 24h, maxTtlMs: 24h },
  }),
});
```

**为什么放在引擎层**：宿主 `autoRuleWriter.js` 写规则时算 TTL，引擎 `errorRouter.js` 算规则剩余阻断时长，两处都依赖这份常量。放引擎 `config/` 是唯一不违反白名单、又能被两侧引用的位置。

**命名空间隔离**（`src/lib/optimizer/ruleRepository.js`）：

```js
export const RULE_NAMESPACES = Object.freeze({ user: "user", auto: "auto", migrated: "migrated" });
export const RULE_STATUSES = Object.freeze({ active: "active", decaying: "decaying", archived: "archived", pending_review: "pending_review" });
// 规则唯一键：命名空间 | 供应商 | 类别。
export function buildRuleKey({ namespace = "auto", provider, category }) {
  return `${namespace || "auto"}|${provider || "unknown"}|${category || "unknown"}`;
}
```

`user` 命名空间的规则在 `upsertRule` 中**受保护**（自动流程不能覆盖用户手写规则）。规则 key 不含命名空间的话，自动规则会撞掉用户规则——这是加命名空间的首要原因。

**分段衰减退出**（自动 `avoid` 类规则）：

```js
export const AVOID_DECAY = Object.freeze({ intervalMs: 6 * OPTIMIZER_RULE_TTL.hourMs, factor: 0.5, maxSteps: 3 });
```

每 6 小时权重 ×0.5，3 次后归零 → 归档。含义：**一个「避开某供应商」的自动规则，如果持续命中却不复发，就该自然退场**，而不是永久生效。

**归档冷却期**：

```js
export const ARCHIVE_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
// TTL 到期本就是规则自然结束，若继续冷却会让 15 分钟的限流规则 7 天内无法重建。
export const ARCHIVE_COOLDOWN_EXEMPT_REASONS = Object.freeze(["ttl", "max_ttl", "cooldown_expired"]);
```

**高风险动作默认进人工审核**（`autoRuleWriter.js`）：

```js
// exclude / excludeAll 属于「把供应商踢出路由」的不可逆动作，默认不自动生效。
status: action === "exclude" || action === "excludeAll" ? "pending_review" : "active",
```

### 3.8 后台 AI 归纳（`src/lib/optimizer/realtimeRuleParser.js`）

**三层置信度决策**是这条链路的核心设计：

```
高置信度  → 直接执行动作（写规则 + 立即生效）
中置信度  → 走退避兜底（不写规则，只记录 + 延后重试）
低/未命中 → 写入未知签名队列（unknownSignatures），等待更多样本
```

**执行顺序：模板优先 → AI 兜底**：

```js
// 模板优先：命中直接写规则，不调 AI。
const template = matchTemplate({ provider, status, rawText, signature });
if (template) {
  const saved = await persistAutoRule({ ...template, source: "template", ttlMs: resolveRateLimitTtlMs(normalized, nowMs) });
  return { ok: Boolean(saved?.ok), result: saved?.action === "updated" ? "rule_updated" : "rule_created", source: "template", ... };
}
// 模板未命中才考虑 AI。
```

**AI 调用的多重闸门**（防止 token 失控）：

```
- 单签名 1 小时内不重复尝试（退避）
- 单签名最多 3 次（AI_MAX_ATTEMPTS_PER_SIGNATURE），超限 → queueStatus = "exhausted"
- 每日配额（aiDailyLimit），超限只记录不调用
- 失败/非法输出同样消耗一次退避额度
- 成功缓存 5 分钟 / 失败缓存 10 分钟
```

**关键约束**：AI 只产出**结构化规则描述**（类别 + 动作 + 关键词），由系统编译成规则。AI **不允许写裸正则**。这是防止「AI 写出一个灾难性正则导致 ReDoS 或全量误伤」的第一道防线。

### 3.9 运行时快照与重启恢复（`src/sse/services/optimizerRuntime.js`）

后台刷新数据库 → 请求热路径同步读内存快照：

```js
export async function refreshOptimizerRuntime(options = {}) {
  // 已有刷新任务时复用同一个 Promise，避免并发查询。
  if (state.refreshPromise && !options.force) return state.refreshPromise;
  state.refreshPromise = Promise.all([
    import("@/lib/db/index.js"),
    import("@/lib/db/repos/settingsRepo.js"),
    import("@/lib/optimizer/ruleRepository.js"),
    import("@/lib/optimizer/cooldownPolicy.js"),
  ]).then(async ([db, settingsRepo, ruleRepo, cooldownPolicy]) => {
    const settings = options.settings || (await settingsRepo.getSettings()).autoOptimizer;
    const actions = await db.listActiveOptimizerActions();
    const assessments = await db.getLatestOptimizerAssessments();
    // 过期规则即使尚未被调度归档，也不得进入请求路径。
    const nowMs = Date.now();
    const errorRules = (await ruleRepo.listActiveErrorRules().catch(() => [])).filter((rule) => !isExpiredRule(rule, nowMs));
    const cooldownConfigs = await cooldownPolicy.listCooldownConfigs().catch(() => ({}));
    state.snapshot = { actions, assessments, errorRules, traffic: {}, loadedAt: Date.now() };
    // 重启后按剩余 TTL 重建规则驱动的供应商冷却。
    restoreBlockingRuleCooldowns(state.snapshot.errorRules, nowMs);
    return state.snapshot;
  }).catch((error) => {
    // 记录刷新错误，但不清除旧快照（fail-open 到上一份可用数据）。
    state.lastError = error?.message || "optimizer runtime refresh failed";
    return state.snapshot;
  }).finally(() => { state.refreshPromise = null; });
  return state.refreshPromise;
}
```

**`restoreBlockingRuleCooldowns` 的必要性**：冷却表在内存中，进程重启后为空。若不重建，**重启后第一个请求会直接打向已被规则阻断的供应商**。这是真实事故驱动的补丁：

```js
function restoreBlockingRuleCooldowns(rules, nowMs) {
  for (const rule of rules || []) {
    // 只恢复会阻断请求的动作。
    if (!BLOCKING_RULE_ACTIONS.has(String(rule?.action || "").toLowerCase())) continue;
    const remaining = ruleBlockRemainingMs(rule, nowMs);
    if (remaining <= 0) continue;
    restoreProviderCooldown(rule.provider, {
      expiresAt: nowMs + remaining, category: rule.category,
      source: "rule_restore", ruleId: rule.ruleId || rule.id || null, now: nowMs,
    });
  }
}
```

**引擎 → 宿主的回调注入**（`buildRuleEngineRuntime`）：

```js
return {
  enabled: true,
  rules: Array.isArray(state.snapshot.errorRules) ? state.snapshot.errorRules : [],
  cooldownConfigs: state.cooldownConfigs || {},
  onResult: (payload) => {
    const result = payload?.result;
    // 只有冷却决策才算繁忙信号。
    if (result && (result.cooldown || result.decision?.action === "cooldown")) {
      try {
        recordModelBusy(payload.input?.model, {
          nowMs: Number.isFinite(Number(payload.input?.nowMs)) ? payload.input.nowMs : Date.now(),
          cooldownMs: result.cooldown?.cooldownMs || result.decision?.cooldownMs || 0,
          category: result.decision?.category || null,
          status: result.normalized?.status ?? payload.input?.status ?? 0,
          source: "cooling",
        });
      } catch { /* 繁忙度记录失败忽略 */ }
    }
    // 动态导入宿主规则引擎处理器，避免热路径静态依赖。
    import("@/lib/optimizer/ruleEngine.js")
      .then((mod) => mod.handleRuleEngineOutcome(payload))
      .catch(() => null);
  },
  // 成员请求成功后回调：按成功衰减繁忙分。
  onSuccess: (model) => {
    try { recordModelSuccess(model); } catch { /* 忽略统计异常 */ }
  },
};
```

---

## 4. 模型工具：评分、排序、门控、繁忙度

### 4.1 能力评分与档位

评分来自 `optimizer_assessments.score`（0-100），按能力分组：

```js
export const SCORE_CAPABILITY_GROUPS = {
  composite: ["text", "code", "tool"],
  vision: ["vision"],
  audio: ["audio"],
};
```

档位划分（`tierForCapability`）：

```js
// >= 90 → 4；>= 80 → 3；>= 70 → 2；>= 60 → 1；否则 0。
function tierForCapability(rawScore) {
  if (rawScore >= 90) return 4;
  if (rawScore >= 80) return 3;
  if (rawScore >= 70) return 2;
  if (rawScore >= 60) return 1;
  return 0;
}
```

对应 UI 的三档展示：`80-89` 高档 / `70-79` 中档 / `60-69` 低档 / `<60` 警示。

**默认值兜底**：无评估记录时给中性分 50（`DEFAULT_CAPABILITY_SCORE`），避免「缺数据 = 系统性压低」。

**探针产出与人工评分的区分**：

```js
// 判断评估记录是否由真实可达性探针产出（而不是手动写的评分）。
function isProbeAssessment(assessment) {
  return assessment && assessment.evidenceSource === "probe" && typeof assessment.score !== "number";
}
// 优先返回用户/外部 AI 写入的 score；score 缺失且是 probe 时 fallback 返回 null（不派生）。
export function scoreAssessment(assessment) { ... }
```

即：**探针只产出可达性/延迟证据，不直接给能力分**。能力分必须有人写或有外部 AI 写。

### 4.2 L2 加权排序（`src/lib/optimizer/l2Ranking.js`）

**两套权重**（按设置切换）：

```js
export const DEFAULT_L2_WEIGHTS = Object.freeze({ capability: 0.55, cacheAffinity: 0.30, health: 0.15 });
export const DEFAULT_L2_WEIGHTS_2B = Object.freeze({ capability: 0.40, quotaRemaining: 0.20, expiryUrgency: 0.20, cacheAffinity: 0.15, health: 0.05 });
```

2b 触发条件：`settings.l2QuotaWeightingEnabled === true || settings.l2Stage === "2b"`。显式 `weights` > `settings.l2Weights` > 默认。

**逐候选缺项剔除 + 重归一化**（保证所有候选满分一致，避免缺数据被系统性压低）：

```js
// 缺数据的项逐项剔除并重归一化剩余权重。
const denominator = items.reduce((sum, item) => sum + item.weight, 0) || 1;
const score = items.reduce((sum, item) => sum + (item.weight / denominator) * item.value, 0);
```

**缓存亲和因子**（同模型 5 分钟内命中=1，5→30 分钟线性衰减到 0）：

```js
const CACHE_FULL_MS = 5 * 60 * 1000;
const CACHE_DECAY_MS = 25 * 60 * 1000;
```

**健康因子折算繁忙度惩罚**：

```js
// 繁忙度折算后的健康因子：越繁忙健康分越低。
const health = clamp01(rawHealth * (1 - BUSYNESS_TUNING.healthPenaltyRatio * clamp01(busyness.score)));
```

**排序键（能力档优先 + 近似同分时繁忙微调）**：

```js
// 高繁忙桶只在同档分数接近时参与比较，不再作为全局第一排序键。
const busyBucket = busyness.level === "high" ? 1 : 0;

// 排序：能力档位优先；同档内分差明显按分数，分差很小时才用繁忙桶微调。
const sorted = [...scored].sort((left, right) => {
  // 跨档永远先比能力档位，繁忙度无权把高档模型压到低档之后。
  if (left.tier !== right.tier) return right.tier - left.tier;
  // 同档分数差。
  const scoreGap = right.score - left.score;
  // 分差超过阈值时按分数排序，避免繁忙度影响正常的能力分差异。
  if (Math.abs(scoreGap) > BUSYNESS_TIE_EPSILON) return scoreGap;
  // 分差很小时：低繁忙桶优先，其次分数，最后保持原顺序。
  return left.busyBucket - right.busyBucket || scoreGap || left.index - right.index;
});
```

> `BUSYNESS_TIE_EPSILON = 0.02`。
>
> **设计取舍**：繁忙度**无权跨档压制**——跨档永远先比能力档位；同档内分差明显时按分数，只有分数接近（≤0.02）时高繁忙桶才后置。早期「高档繁忙整体后置到所有正常模型之后」的跨档压制已从 L2 移除（繁忙度尚未证明有跨档收益），`busyBucket` 仅作同档近似同分的 tie-breaker。

**输出 diagnostics**（L3 门控与 UI 解释共用）：

```js
diagnostics: sorted.map((item) => ({
  model: item.model, tier: item.tier, effectiveTier: item.effectiveTier,
  busyLevel: item.busyness?.level || "low",
  busyScore: Number((item.busyness?.score || 0).toFixed(4)),
  score: Number(item.score.toFixed(4)),
  terms: item.terms,
}))
```

### 4.3 L3 margin 门控（`src/lib/optimizer/l3Gate.js`）

`router` 策略下，决策模型会额外消耗一次调用。门控的目的是：**L2 分差够大时直接用 top1，省掉这次调用**。

```js
export const DEFAULT_L3_MARGIN = 0.08;
export const DEFAULT_L3_TOP_K = 6;
```

判定：

```js
// 只有单个候选时无需调用决策模型。
if (candidates.length <= 1) return { skip: true, pick: candidates[0] || null, candidates, margin, gap: null, reason: "single" };

const gap = Number.isFinite(firstScore) && Number.isFinite(secondScore) ? firstScore - secondScore : null;

// 存在能力歧义或分数缺失时不跳过关控，继续交给决策模型。
if (!gateEnabled || input.ambiguity === true || gap === null || gap < margin) {
  return {
    skip: false, pick: null,
    candidates: candidates.slice(0, Math.min(topK, candidates.length)),
    margin, gap,
    reason: input.ambiguity === true ? "ambiguity" : (gap === null ? "no_scores" : "decision"),
  };
}
// 分差达到 margin 且无歧义时直接选 top1，省掉决策调用。
return { skip: true, pick: candidates[0], candidates: [candidates[0]], margin, gap, reason: "margin" };
```

**能力歧义定义**（`src/sse/handlers/chat.js`）：

```js
// 存在工具或非纯文本能力时视为歧义。
const hasAmbiguity = (Array.isArray(body?.tools) && body.tools.length > 0)
  || ["vision", "image", "audio", "tts", "transcription"].some((cap) => capabilitySet.has(cap));
```

即：**有工具调用或多模态需求时，不允许「无脑选 top1」**，必须保留决策模型判断。因为此时 L2 的能力分无法充分区分模型。

### 4.4 繁忙度慢变量（`src/lib/optimizer/modelBusyness.js`）

**为什么是「慢变量」**：冷却是**快信号**（有明确到期时间，分钟级），繁忙度是**慢信号**（滚动统计，小时级衰减）。两者用途不同：

```
冷却表     → 决定「现在能不能用」   → 硬过滤，候选直接剔除
繁忙度     → 决定「哪个更值得用」   → 软降权，只影响排序
```

**常量与调参表**：

```js
export const BUSYNESS_SHORT_WINDOW_MS = 60 * 60 * 1000;   // 1h 窗口
export const BUSYNESS_WINDOW_MS = 24 * 60 * 60 * 1000;      // 24h 窗口
export const BUSYNESS_HALF_LIFE_MS = 2 * 60 * 60 * 1000;    // 2h 半衰期

export const BUSYNESS_TUNING = Object.freeze({
  baseIncrement: 0.3,        // 每次繁忙信号的基础增量
  cooldownIncrement: 0.45,   // 冷却时长带来的最大增量
  cooldownScaleMs: 30 * 60 * 1000,  // 折算冷却增量的基准时长（30 分钟以上给满）
  probeIncrement: 0.15,      // 探针繁忙信号的附加增量
  successDecayFactor: 0.5,   // 单次成功对繁忙分的衰减系数
  maxScore: 1,
  highThreshold: 0.6,        // 高档：达到后进入高繁忙桶，仅在同能力档内 tie-break
  mediumThreshold: 0.3,      // 中档：同档内健康分降权
  healthPenaltyRatio: 0.3,   // L2 健康因子的最大繁忙惩罚比例（跨档压制已移除）
  sortPenaltyHigh: 20,       // 组合生成排序惩罚：高档加 20（≈ 降一档）
  sortPenaltyMedium: 8,
});
```

**指数衰减**：

```js
export function decayBusyScore(score, elapsedMs) {
  if (!Number.isFinite(Number(score)) || Number(score) <= 0) return 0;
  const elapsed = Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) > 0 ? Number(elapsedMs) : 0;
  if (!elapsed) return clamp01(score);
  // 按半衰期指数衰减。
  return clamp01(Number(score) * Math.pow(0.5, elapsed / BUSYNESS_HALF_LIFE_MS));
}
```

**增量计算**：

```js
// 冷却时长转数值。
const cooldownMs = Math.max(0, Number(details.cooldownMs) || 0);
// 冷却带来的增量。
const cooldownPart = clamp01(cooldownMs / BUSYNESS_TUNING.cooldownScaleMs) * BUSYNESS_TUNING.cooldownIncrement;
// 探针繁忙信号的附加增量。
const probePart = details.source === "probe" ? BUSYNESS_TUNING.probeIncrement : 0;
// 本次增量合计。
const increment = BUSYNESS_TUNING.baseIncrement + cooldownPart + probePart;
// 合并后的繁忙分。
const nextScore = Math.min(BUSYNESS_TUNING.maxScore, clamp01(decayed + increment));
```

**成功衰减**（关键：不新建记录）：

```js
export function recordModelSuccess(model, details = {}) {
  const key = busynessKey(model);
  if (!key) return null;
  const previous = readRecord(key);
  // 没有繁忙记录时不新建，避免为每个正常模型膨胀表。
  if (!previous) return null;
  // 先衰减再乘以成功衰减系数。
  const decayed = decayBusyScore(previous.score, now - Number(previous.scoreAt || 0));
  const nextScore = clamp01(decayed * BUSYNESS_TUNING.successDecayFactor);
  ...
}
```

**冷却信号合并**（这正是 §1.3 那个 bug 的修复点）：

```js
export function getModelBusyness(model, options = {}) {
  const view = computeView(key ? readRecord(key) : null, now);
  if (!options.includeCooldown) return view;
  const cooling = resolveActiveCooldownForModel(model, options.records, now);
  if (!cooling) return view;
  // 冷却中视为最高繁忙并延长最后繁忙时间。
  return {
    ...view,
    score: 1, level: "high", cooling: true, coolingUntil: cooling.expiresAt,
    cooldownMs1h: Math.max(view.cooldownMs1h, Math.max(0, cooling.expiresAt - now)),
    cooldownRatio1h: Math.max(view.cooldownRatio1h, clamp01(Math.max(0, cooling.expiresAt - now) / BUSYNESS_SHORT_WINDOW_MS)),
  };
}
```

注意：`score: 1, level: "high"` 被**强制覆盖**，但 `count1h / count24h` 保留 events 原始统计——这就是为什么 transport 类错误（只写冷却表、不走 events）会出现「红点 + 0 次」的组合。UI 层必须处理这个组合（见 §4.5）。

**进程内全局状态**：`Symbol.for("10router.optimizerModelBusyness.v1")`，防 Next.js 热重载产生多份表。

### 4.5 UI 呈现：右上角圆点（本文档的触发场景）

**问题**：最初用 Badge 组件渲染繁忙标签，`Badge.js` 只识别 `variant` 属性，而全项目 21 处调用传的是 `tone` —— **tone 被完全忽略，所有繁忙徽标渲染成灰色**。修好颜色后又发现第二个问题：**带文字的标签在卡片右上角把布局挤变形了**。

**最终方案**：右上角绝对定位的圆点 + 页面图例。

```jsx
// tone 到圆点颜色的映射（与 busynessBadgeMeta 保持一致）。
const BUSY_DOT_COLOR = {
  red: "bg-red-500 shadow-[0_0_0_2px_rgba(239,68,68,0.25)]",
  amber: "bg-amber-500 shadow-[0_0_0_2px_rgba(245,158,11,0.25)]",
};

// 卡片右上角的繁忙度圆点指示器：不占空间，hover 显示完整 tooltip。
function BusyDot({ tone, title }) {
  const color = BUSY_DOT_COLOR[tone] || BUSY_DOT_COLOR.red;
  // 圆点本体开启指针事件以承接 title 悬浮提示，外层容器仍是穿透点击。
  return <span className={`pointer-events-auto inline-block size-1.5 rounded-full ${color}`} title={title} aria-hidden="true" />;
}
```

调用点（4 处，统一写法）：

```jsx
{busyMeta ? <span className="pointer-events-none absolute top-0.5 right-1 z-10"><BusyDot tone={busyMeta.tone} title={busynessTooltip(model.busyness)} /></span> : null}
```

> **`pointer-events-none` 陷阱**：`title` 属性必须挂在**开启指针事件**的元素上。最初把它挂在外层 `pointer-events-none` 容器上，鼠标永远触达不到，hover 完全无反应。现方案：外层容器穿透（不挡卡片点击），圆点本体开 `pointer-events-auto` 承接 title。

**tooltip 逻辑（修复「显示 0 次」的误导）**：

```jsx
// 繁忙度悬浮说明：冷却中优先显示剩余时长，否则展示限流统计。
function busynessTooltip(busyness) {
  if (!busyness) return "";
  // 冷却中优先展示剩余时长（events 可能为空，冷却来自 transport/账号停用等非限流类信号）。
  if (busyness.cooling) {
    const remainingSec = Math.max(0, Math.floor((Number(busyness.coolingUntil) || 0 - Date.now()) / 1000));
    const remainingText = remainingSec >= 3600
      ? translateTemplate("{h}h {m}m left", { h: Math.floor(remainingSec / 3600), m: Math.floor((remainingSec % 3600) / 60) })
      : translateTemplate("{m}m {s}s left", { m: Math.floor(remainingSec / 60), s: remainingSec % 60 });
    const eventsHint = (busyness.count1h > 0 || busyness.count24h > 0)
      ? translateTemplate("; {count1h} in 1h, {count24h} in 24h", { count1h: busyness.count1h, count24h: busyness.count24h })
      : "";
    return translateTemplate("Cooling down, {remaining}", { remaining: remainingText }) + eventsHint;
  }
  const ratio = Math.round((Number(busyness.cooldownRatio1h) || 0) * 100);
  return translateTemplate("Busyness: {count1h} rate limits in 1h, {count24h} in 24h; cooldown ratio {ratio}%", {
    count1h: Number(busyness.count1h) || 0, count24h: Number(busyness.count24h) || 0, ratio,
  });
}
```

**页面图例**（与评分档位图例并列）：

```jsx
// 繁忙度图例：和评分档位并列展示。
function BusyLegend() {
  const entries = [
    { tone: "red", label: translate("Frequently busy or cooling down") },
    { tone: "amber", label: translate("Moderately busy") },
  ];
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border-subtle bg-surface-2/40 px-3 py-2 text-[11px] text-text-muted" aria-label={translate("Busy dot legend")}>
      <span className="font-medium text-text-main">{translate("Busy dot")}</span>
      {entries.map((entry) => (
        <span key={entry.label} className="inline-flex items-center gap-1.5">
          <span className="inline-block size-2 rounded-full" style={{ backgroundColor: entry.tone === "red" ? "#ef4444" : "#f59e0b" }} />
          <span>{entry.label}</span>
        </span>
      ))}
      <span className="text-text-subtle">{translate("Shown as a top-right dot on each card")}</span>
    </div>
  );
}
```

### 4.6 可达性探针（`src/lib/optimizer/probes.js`）

**调度策略：繁忙度低者优先 + 跨供应商轮转交叉**。

```js
// 构造探针调度顺序：繁忙度低者优先，同繁忙度保持输入顺序，再按供应商轮转交叉调度。
export function buildProbeSchedule(models = [], options = {}) {
  const entries = (Array.isArray(models) ? models : []).map((model, index) => ({
    model, index,
    provider: providerOf(model) || "__unknown__",
    busyScore: getModelBusyness(model, { nowMs, includeCooldown: false }).score,
  }));
  // 先按繁忙分升序稳定排序：低繁忙优先，同分按原顺序。
  const sorted = entries.sort((left, right) => left.busyScore - right.busyScore || left.index - right.index);
  // 按供应商分组，组内保持已排序顺序。
  const groups = new Map();
  for (const entry of sorted) {
    if (!groups.has(entry.provider)) groups.set(entry.provider, []);
    groups.get(entry.provider).push(entry);
  }
  // 逐个轮次从每组取一个模型，实现跨供应商交叉调度。
  let round = 0;
  while (schedule.length < entries.length) {
    let advanced = false;
    for (const group of groupQueue) {
      if (round >= group.length) continue;
      schedule.push(group[round].model);
      advanced = true;
    }
    if (!advanced) break;
    round += 1;
  }
  return schedule;
}
```

**为什么这样排**：① 不去探明显繁忙的模型（探了大概率也失败，还加重负载）；② 跨供应商轮转，避免探针压力全压在一个供应商上。

**单个模型内部严格串行**，可按并发度并行多个模型。

### 4.7 L0 前置过滤的账号级细节（`src/sse/services/optimizerRuntime.js`）

一个容易踩坑的判断：**账号级 429 不该升级成整供应商剔除**。

```js
// 账号级 429 不该升级成整供应商剔除：该供应商还有别的可用账号时，
// 保留它的候选，让账号层去换号，而不是让整个供应商从请求里消失。
const siblingProviders = new Set([...coolingProviders].filter((provider) => hasUsableSiblingAccount(provider, { now: context.nowMs })));
// 真正需要整组剔除的供应商。
const prunedProviders = new Set([...coolingProviders].filter((provider) => !siblingProviders.has(provider)));
```

**额度耗尽剔除 + 兜底不空转**：

```js
// 兜底不空转：仅因额度耗尽被清空时回落到冷却过滤后的顺序，避免返回空列表。
const quotaFallback = quotaExhaustedModels.length > 0 && effectiveModels.length === 0 && coolingFilteredModels.length > 0;
if (quotaFallback) {
  effectiveModels = coolingFilteredModels;
  primary = primaryBeforeQuota;
}
```

**总开关语义**（一条重要的一致性约束）：

```js
// 总开关关闭时本模块不得改变路由：冷却只记录不裁剪，
// 否则"默认关闭"的模块仍会减少候选，却对外声称 disabled。
const moduleEnabled = settings.enabled !== false;
const rateLimitPolicy = {
  enabled,
  filter: enabled && moduleEnabled && Boolean(authorized),
  // 全冷却口径统一为 fail-open：只有用户显式关闭才快速失败。
  allowAllCoolingFallback: settings.rateLimitAllowAllCoolingFallback !== false,
  modelScopeEnabled: settings.modelScopeCooldownEnabled !== false,
};
```

`enabled` 与 `filter` 分离：前者决定「429 是否落库」，后者决定「是否剔除候选」。

---

## 5. 具体方案（评审后要落地什么）

以下按优先级排列，每项都写明**问题 → 方案 → 验收口径**。

### 方案 A：规则作用域判定的准确率提升

**问题**：当前作用域判定完全依赖「错误文本/响应体是否点名了候选模型」。大量上游错误不点名模型（只说 `rate limit exceeded`），此时一律退化为 provider 级冷却——**可能过度剔除**。反之，若错误文本偶然包含一个候选模型片段，会退化为 model 级冷却——**可能剔除不足**。

**方案**：
1. 在 `errorSignature.js` 增加 `ambiguousScope` 标记：当错误文本包含模型名但该模型名不在候选集内时标记为「可疑」；
2. `errorRouter.js` 决策时对 `ambiguousScope` 走 **model 级冷却 + provider 级降权**（软惩罚），不硬剔除；
3. 增加 `scopeConfidence` 字段透出到 `prefilterTrace`，供事后统计。

**验收**：统计近 7 天 `scope` 分布，`provider` / `model` / `ambiguous` 三类各占比可查；对 `ambiguous` 样本人工抽样 50 条，误剔除率 < 2%。

**状态**：未实现（`ambiguousScope` / `scopeConfidence` 字段当前未落到引擎与 `prefilterTrace`）。

### 方案 B：AI 归纳的「回放验证」闸门

**问题**：AI 归纳出的规则当前直接进入 `auto` 命名空间生效（`exclude`/`excludeAll` 除外，它们进 `pending_review`）。这意味着**一次错误的 AI 归纳会直接影响线上路由**。

**方案**：
1. AI 产出候选规则后，先在**历史日志回放**上验证：用 `ruleMatcher` 对历史错误事件跑一遍，统计 `命中数 / 误伤数`；
2. 误伤率超阈值（如误伤 > 5% 命中样本，或命中样本 < 5）→ 降级为 `observe`；
3. 通过验证的规则写入 `auto` 命名空间并标记 `verifiedAt`；
4. `autoRuleWriter.js` 增加 `verified` 入参，未验证的候选不允许 `status: "active"`。

**状态**：回放事件收集与 AI 归纳退避已落地（见 `coldStartJob.js` 的回放样本收集与 `tests/unit/optimizer-review-ai-induction-gate.test.js` 的「单签名 3 次后不再调 AI」用例）；「误伤率超阈值 → 降级 observe」尚未单独落测试。**验收**：`tests/unit/optimizer-review-ai-induction-gate.test.js`。

### 方案 C：规则冲突的可观测性补齐

**问题**：`resolveBestRule` 只取最强一条，其余记为 `conflicts`（仅 ID），但这些冲突**没有被持久化，也没有 UI 展示**。用户无法知道「我写的规则被系统模板盖掉了」。

**方案**：
1. `prefilterTrace` 增加 `conflicts` 字段（规则 ID + 来源 + 动作）；
2. 模型工具「日志」页签展示冲突列表；
3. 冲突中若用户规则（namespace=user）被自动规则盖过，前端给出提示。

**状态**：未实现——`conflicts` 目前仅在 `ruleEngine.js` 计算出，未持久化、无 UI 展示，也无对应测试文件。

### 方案 D：i18n 词典缓存失效机制

**问题**（本次已诊断，属遗留缺陷）：`src/i18n/runtime.js` 的 `loadModelToolsTranslations(locale)` 只在页面初始化时 fetch 一次，存入模块级变量 `modelToolsTranslationMap`，**没有缓存失效机制**。改 JSON 后 HMR 不会重新 fetch，浏览器会一直用旧词典。这直接导致了本次「多语言配置有问题」的误报（配置本身完全正确，235 个 key 三语言零缺失，是浏览器缓存）。

**方案**：
1. 词典请求加 `?v=<buildId>` 或用 `cache: "no-store"`；
2. 开发环境下 `loadModelToolsTranslations` 支持强制重载（`window.__forceReloadTranslations()`）；
3. 更彻底的方案：把模型工具词典改为构建期内联（`next.config` 的 `webpack` 插件或 `import` 静态 JSON），彻底去掉运行时 fetch。

**状态**：已实现（`src/i18n/runtime.js` 词典请求使用 `cache: "no-store"`）。**验收**：改一个词条 → 不硬刷新页面即可生效（开发环境）。

### 方案 E：`<html lang>` 随语言切换

**问题**：切换语言后 `<html lang>` 属性不更新，影响屏幕阅读器的发音语言选择（无障碍缺陷）。

**方案**：语言切换的 setter 里同步 `document.documentElement.lang = locale`。

**验收**：切换语言后检查 `<html lang>`；axe-core 扫描无 lang 相关告警。

**状态**：未实现（代码中未见 `documentElement.lang` 同步赋值）。

### 方案 F：unknown-signature 出队阈值落地

**问题**：仓库层 `src/lib/db/repos/unknownSignaturesRepo.js` **只负责去重计数 / 样本保留 / 查询**（`UNKNOWN_SAMPLE_MAX_LINES = 5`，`windowCountJson = "{}"`，`queueStatus = "collecting"`），**已剥离出队/轮询语义**。此前设计中提到的「10 分钟内 ≥5 次 / 累计 ≥10 次 / 跨 24h ≥20 次」出队阈值，**在当前仓库代码中并不存在**。

**方案**：把出队阈值下沉到仓库层，或新建独立的 `unknownSignatureQueue` 服务：
- 判定条件（建议）：10 分钟窗口内 ≥5 次 → 进入 AI 归纳队列；或累计 ≥10 次 → 进入；
- `windowCountJson` 从 `{}` 改为真正的滚动窗口计数；
- 出队后 `queueStatus` 迁移 `collecting → queued → exhausted`。

**状态**：该出队阈值方案未采纳，现由「AI 识别失败 3 次标 `exhausted`」机制取代（见 `realtimeRuleParser.js` / `ruleEngine.js`）。

### 方案 G：冷却配置的 UI 可视化

**问题**：`resolveCooldownConfig` 支持 `provider|category` 维度的覆盖，但这些覆盖只能在 DB 里改，UI 无入口。

**方案**：模型工具页增加「冷却策略」区，按类别展示 base / retryMax / max / multiplier，支持单类别覆盖编辑。

**状态**：已实现（`CooldownPoolView.js` 已接入优化器页）。**验收**：暂无同名专项测试文件（现有冷却相关测试见 `tests/unit/optimizer-rule-engine.test.js`、`tests/unit/optimizer-error-router.test.js` 等）。

---

## 6. 已知限制与开放问题（请评审重点关注）

### 6.1 设计上的取舍（已实现，但值得挑战）

| 取舍 | 现状 | 代价 |
|---|---|---|
| 规则冲突「先命中者胜」 | 只执行最强一条 | 弱规则永远不生效，只能事后审计 |
| AI 归纳直接生效 | `exclude` 类除外 | 一次错误归纳会污染线上路由（方案 B 修复中） |
| 冷却表只在内存 | 进程重启需从规则重建 | 重启瞬间有微小窗口（`restoreBlockingRuleCooldowns` 缓解） |
| 繁忙度只在内存 | `Symbol.for(...)` 全局态 | 多实例部署时各实例视图不一致 |
| 探针不产出能力分 | 只有可达性/延迟证据 | 能力分仍需人工或外部 AI 写入 |
| `exclude` 类需人工审核 | `pending_review` | 自动化程度打折，但避免不可逆误伤 |

### 6.2 明确的「未实现」清单（避免评审误判为 bug）

```
✗ unknown-signature 的 10min≥5 / 累计≥10 / 跨24h≥20 出队阈值 —— 仓库层不存在
✗ i18n 词典缓存失效机制 —— 不存在
✗ <html lang> 随语言更新 —— 不存在
✗ 评分档位图例在「Generate Combos by Score」标签页 —— 目前只在默认「Providers & Reachability」页
✗ 引擎层与宿主的双向依赖 —— 不存在（架构红线，禁止引入）
```

### 6.3 请评审者回答的问题

1. **`account_disabled` 忽略短 Retry-After 的判据**（`retryRaw < baseMs`）是否足够稳健？有没有更可靠的信号可以区分「账号层临时锁」和「真封禁」？
2. **规则作用域判定**（点名模型 → model 级，否则 provider 级）在多大比例的真实错误上会误剔除？有没有更廉价的补充信号？
3. **繁忙度强制覆盖 `score = 1`**（冷却中）是否会让「刚好在冷却中的模型」在 L2 排序中被过度惩罚？
4. **L3 margin 默认 0.08** 是怎么定的？有没有离线回放数据支撑这个阈值？
5. **AI 归纳的回放验证闸门（方案 B）** 的误伤率阈值定多少合理？样本量要求多少？
6. **多实例部署下繁忙度视图不一致** 是否需要持久化？如果需要，SQLite 写入频率会不会成为瓶颈？
7. **`evaluateRoutingError` 的 `matched` 语义**（自动分类时 `matched = false` 但 `decision` 非空）是否容易导致宿主误判？是否应该改成显式的 `source` 枚举字段？

---

## 7. 关键文件索引

### 引擎层（`open-sse/`，白名单内）

| 文件 | 职责 |
|---|---|
| `open-sse/services/errorSignature.js` | 错误归一化、签名、结构化抽取、内置分类器 |
| `open-sse/services/ruleMatcher.js` | 结构化规则匹配、冲突仲裁 |
| `open-sse/services/errorRouter.js` | 规则求值、冷却决策、冷却写入 |
| `open-sse/services/modelRateLimitCooldown.js` | 冷却表（provider/model 双作用域） |
| `open-sse/services/combo.js` | 组合回退主循环（调用 `evaluateRoutingError`） |
| `open-sse/services/optimizerPolicy.js` | 请求前长期策略 |
| `open-sse/services/prefilterTrace.js` | 前置过滤可观测性 |
| `open-sse/config/optimizerRules.js` | TTL 常量唯一来源 |

### 宿主层（`src/`）

| 文件 | 职责 |
|---|---|
| `src/sse/handlers/chat.js` | 请求编排、L3 门控、能力歧义判定 |
| `src/sse/services/optimizerRuntime.js` | 运行时快照、冷却应用、重启恢复、规则引擎注入 |
| `src/sse/services/accountSignalScope.js` | 兄弟账号可用性判定 |
| `src/lib/optimizer/modelBusyness.js` | 繁忙度慢变量 |
| `src/lib/optimizer/l2Ranking.js` | L2 加权排序 |
| `src/lib/optimizer/l3Gate.js` | L3 margin 门控 |
| `src/lib/optimizer/capabilityScore.js` | 能力分聚合与分组 |
| `src/lib/optimizer/providerQuotaSignals.js` | 供应商额度信号 |
| `src/lib/optimizer/accountQuotaSignals.js` | 账号额度信号 |
| `src/lib/optimizer/ruleRepository.js` | 规则存储、命名空间、归档冷却 |
| `src/lib/optimizer/autoRuleWriter.js` | 自动规则写入、TTL/衰减、审核状态 |
| `src/lib/optimizer/ruleEngine.js` | 引擎结果落库、未知签名入队、日志 |
| `src/lib/optimizer/realtimeRuleParser.js` | 模板优先 → AI 归纳 |
| `src/lib/optimizer/probes.js` | 可达性探针与调度 |
| `src/lib/optimizer/coldStartJob.js` | 冷启动规则生成 |
| `src/lib/db/repos/unknownSignaturesRepo.js` | 未知签名审计（无出队语义） |
| `src/app/(dashboard)/dashboard/model-tools/ModelToolsClient.js` | 模型工具面板 |
| `src/app/api/model-tools/route.js` | 模型工具聚合 API |
| `src/i18n/runtime.js` | i18n 运行时（含模型工具词典加载） |

### 相关测试（`tests/unit/`）

```
optimizer-error-router.test.js          错误路由决策
optimizer-rule-engine.test.js           规则引擎
optimizer-rule-induction.test.js        规则归纳
optimizer-rule-lifecycle.test.js        规则生命周期
optimizer-rule-repository.test.js       规则仓库
optimizer-l2-ranking-p2.test.js         L2 排序
optimizer-model-busyness.test.js        繁忙度
optimizer-rate-limit-cooldown.test.js   限流冷却
optimizer-runtime-restart.test.js       重启恢复
optimizer-review-ai-induction-gate.test.js  AI 归纳审核闸门
optimizer-review-archive-cooldown.test.js  归档冷却
optimizer-unknown-signatures.test.js    未知签名
model-scope-cooldown.test.js            模型级冷却
combo-rate-limit-cooldown.test.js       组合限流冷却
inline-business-error.test.js           200 业务错误
model-tools-panel.test.js               模型工具面板
model-tools-i18n-literals.test.js       模型工具多语言
```

### 已有设计文档

```
docs/zh-CN/smart-routing-design-for-review.md      智能路由早期评审文档
docs/zh-CN/archive/smart-routing-health-assessment.md      健康度评估
docs/zh-CN/combo-router-decision-technical-report.md 组合决策路由技术报告
docs/zh-CN/archive/optimizer-routing-remediation.md         路由整改
docs/plans/OPT-001-auto-optimizer/                   自动优化器计划
docs/plans/OPT-002-model-tools/design.md            模型工具独立模块设计
```

---

## 8. 验证方式（评审者可自行复现）

```bash
# 1. open-sse 边界检查（白名单外差异会非 0 退出）。
npm run check:open-sse

# 2. lint。
npx eslint .

# 3. 定向测试。
cd tests && npx vitest run unit/optimizer-error-router.test.js
cd tests && npx vitest run unit/optimizer-rule-engine.test.js
cd tests && npx vitest run unit/optimizer-model-busyness.test.js
cd tests && npx vitest run unit/optimizer-l2-ranking-p2.test.js
cd tests && npx vitest run unit/model-tools-panel.test.js

# 4. 回归判定（测试套件不是全绿基线，约 36 个预期红）。
node tests/__baseline__/verify-no-regression.mjs <results.json>
```

**运行时观察点**：

```
PREFILTER req=<traceId> L2 rank pick=<model> score=<score> terms=<terms> changed=<bool>
CHAT Combo "<name>" router margin-gated → <model> (reason: margin, gap: 0.xxx)
RULE_HIT / ERROR_EVENT / COOLDOWN_SET 结构化日志行
```

---

## 附录 A：本次改动涉及的 UI 缺陷及其根因

| 现象 | 根因 | 修复 |
|---|---|---|
| 所有繁忙徽标都是灰色 | `Badge.js` 只识别 `variant`，全项目 21 处传 `tone` | 补 `tone` → `variant` 映射表 |
| 徽标把卡片布局挤变形 | 带文字标签占据正常文档流 | 改为右上角绝对定位圆点 + 页面图例 |
| 圆点红但 hover 显示「0 次」 | tooltip 只看 events，transport 类错误只写冷却表 | 冷却中优先显示剩余时长 |
| hover 完全无反应 | `title` 挂在 `pointer-events-none` 外层容器上 | title 移到圆点本体，圆点开 `pointer-events-auto` |
| 新词条显示英文原文 | zh-CN/zh-TW/ja 缺 8 个 key | 三个语言包各补 8 条 |
| 「多语言配置有问题」误报 | 浏览器缓存了旧词典（配置本身正确，235 key 三语言零缺失） | 无需改代码，刷新页面即可（根治见方案 D） |

## 附录 B：术语表

| 术语 | 含义 |
|---|---|
| **错误签名** | `provider|status|归一化文本`，同一故障的不同表述归一到同一 key |
| **冷却（cooldown）** | 快信号。某供应商/模型在一段时间内不可用，候选直接剔除 |
| **繁忙度（busyness）** | 慢信号。0-1 的滚动统计，半衰期 2h，影响排序权重 |
| **规则** | 结构化的错误处置策略：匹配条件 + 动作 + 类别 + TTL |
| **命名空间** | `user` / `auto` / `migrated`，决定规则优先级与可写权限 |
| **档位（tier）** | 能力分的离散分级：≥90→4，≥80→3，≥70→2，≥60→1，其余→0 |
| **margin 门控** | L2 分差足够大时跳过决策模型调用，直接取 top1 |
| **作用域** | 冷却作用范围：`provider`（整组）或 `model`（单个模型） |
| **fail-open** | 规则引擎/快照加载异常时放行请求，而不是阻断 |
