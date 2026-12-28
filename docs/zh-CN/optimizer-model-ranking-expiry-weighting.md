# 组合智能路由效果复盘 + 模型级排序与额度到期加权方案

> 状态：**设计稿 v9（已并入 2026-12-18 八轮评审意见，修正取舍示例算术；不含任何代码改动）**
> 依据：用户提供的两段生产日志（`20:39:12–20:53:47`、`20:52:25–20:53:26`）与当前 `local/optimizer-v1.8.8` 工作树源码。
> 关联既有文档：`docs/zh-CN/earliest-expiry-first-architecture.md`（账号级到期优先）、
> `docs/zh-CN/archive/optimizer-routing-remediation.md`（R-01 ~ R-19 评审问题）、
> 规则化方案（错误处理层：错误签名 → 规则 → 冷却/降权 → AI 归纳）。
> 本文只回答三件事：**路由到底有没有用、要不要下沉到模型级、要不要按额度到期加权**。
>
> **v2 修订摘要**（评审结论：方向对、诊断准、与规则化方案正交但有三处必须协调、两处建议修正）：
> ① L2 权重改为先上保守三因子（P2a），观察一周后再加额度项（P2b）；
> ② 降级路径明确也必须走 `optimizeCandidates`；
> ③ R-03 拆为「最小修法（P0，`abandoned` 标志）」与「彻底修法（后续，AbortController）」；
> ④ 补模型级冷却的准入识别规则与 `extractModelFromError`；
> ⑤ 明确「额度到期是排序因子，不生成规则」；
> ⑥ 补决策调用率验收指标（< 30%）；
> ⑦ 排期改为整合两份文档的 P0-1 → P1-2 → P2a → P2b 顺序。
>
> **v3 修订摘要（二轮评审：v2 的 7 点修订全部到位，补 5 个必须现在明确的点 + 修 3 个新问题）**：
> ① `extractModelFromError` 明确放引擎层 `open-sse/services/errorSignature.js` 导出；
> ② `recordModelRateLimit` / `recordRuleCooldown` 的 `scope`、`model` 参数变更写明；
> ③ 冷却匹配顺序改为 **provider 级优先**（整组剔除覆盖 model 级），modelUntil 仅在无 provider 窗口时生效；
> ④ 明确 P2a 的 L2 排序器是 `optimizeCandidates` 内部新阶段，不是独立排序函数；
> ⑤ P0 验收补 R-03 / R-04 / P0-2 三条（第 6–8 条）；
> ⑥ `extractModelFromError` 改为**候选集反查**，修复 `/model[_\s-]?(\w+)/i` 对 `qmodel_latest` 提取错的问题；
> ⑦ L0 的「额度耗尽」判定改用 `earliestPackageRemaining <= 0`，`earliestPackageExpiry` 只用于 L2 过期紧迫；
> ⑧ P2b margin 门控的副作用（决策模型调用率下降影响 cache/行为一致性）写入风险与待确认项。
>
> **v4 修订摘要（三轮评审：8 点修订全部到位，L0 额度耗尽判定仍不精确 + 补两处边界）**：
> ① L0 的额度耗尽判定改为**账号级聚合余量**（`sum(remaining)/sum(total)`）或「所有一次性包耗尽且无周期窗口」，
> **`earliestPackageRemaining` 退回 L2 专用**（不再用于 L0 硬过滤）；
> ② 准入规则 a) 补多命中平局规则：长度相同取错误文本中**最先出现**者，仍相同取候选集顺序靠前者；
> ③ 规则 c) 明确为 a) 的**收紧条件**（仅点名模式命中时才允许走 a) 的反查），防 a) 误判。
>
> **v5 修订摘要（四轮评审：3 点修订到位，但 L0 判定引入储值余额新缺口）**：
> ① L0 判定**优先看 `creditBalance > 0`**（储值余额充足不判耗尽），修复 `earliestPackageRemaining == null`
> 把「只有储值余额」误判为「无存活包」的问题；
> ② `aggregateRemainingRatio` 语义明确：**只对有分母的包计算**（排除 `isCreditBalance: true` 行），
> 无有分母包时为 `null`，储值余额单独判定；
> ③ `connectionsRepo` 需落库的三个字段明确为 `aggregateRemainingRatio` / `hasRecurringWindow` / `creditBalance`；
> ④ 验收补第 9 条（储值余额边界）；兜底方案补「兜底期间由冷却路径兜住，代价一次 429」。
>
> **v6 修订摘要（五轮评审：v5 可作为实现基线，补两个实现口径）**：
> ① 三个字段（`aggregateRemainingRatio` / `hasRecurringWindow` / `creditBalance`）必须**同一次迁移 / 同一刷新路径**
> 一起落库，不允许部分落库；任一为 `undefined` 时 L0 走兜底口径（不判额度耗尽），不做折中判定；
> ② L2 余量项在储值余额账号的取值：无有分母包但 `creditBalance > 0` 时用
> `min(1, creditBalance / creditBalanceThreshold)`（阈值可配，如 1000），两者都没有时余量项权重归零。
>
> **v7 修订摘要（六轮评审：v6 可作为实现基线，补混合账号可比性边界）**：
> ① 余量项无数据时，对该候选**单独重归一化**剩余项权重（能力/缓存/健康按原比例缩放至和为 1.00），
> 保证所有候选满分一致、分数可比；**不得**直接置 0 不归一化（会让缺数据候选被系统性压低）；
> ② `quotaCheckedAt` 陈旧导致余量项与过期项同时归零（§3.3.4 护栏 2）走同一套重归一化逻辑。
>
> **v8 修订摘要（七轮评审：方向对，三处文字需修正）**：
> ① 示例分母修正为**逐项缺失**：只缺余量时分母 0.80（能力 0.40 + 缓存 0.15 + 健康 0.05 + 过期 0.20），
> 余量+过期都缺才是 0.60；原 v7 误把 0.60 套在「只缺余量」上；
> ② 混合场景补 B 也需要重归一化（储值余额无 expiry → 过期项也缺，剩余 0.80）；
> ③ 补重归一化的设计取舍：它保证「缺数据不压低」，但不保证缺数据候选不因剩余项放大而占优；
> 若观察中出现不当优势，后续可用同档中位分或轻微折价（观察项，本期不做）。
>
> **v9 修订摘要（八轮评审：三点修订到位，仅修正一处算术）**：
> 取舍示例的 C 得分由 0.6875 更正为 **0.625**（0.50×0.5 + 0.1875×0.5 + 0.0625×0.5 + 0.25×1.0）；
> 方向不变（0.625 > 0.50，C 仍反超 A）。

---

## 0. 结论速览

| 问题 | 结论 |
| --- | --- |
| 智能路由有效果吗 | **可用性有效，选择质量无效**。35 次请求里 34 次被路由到同一个模型（成功选中的 100%），23 个候选的区分度为 0；唯一一次决策超时降级，代价 124 秒。 |
| 要不要扩到模型级 | **要，但只扩「运行时冷却」层**，不动规则引擎的 `rule.provider` schema。日志里同供应商两个模型锁定时长不同（60s / 300s），供应商级聚合会把长的强加给短的。 |
| 要不要按额度到期加权 | **要，且是低成本改造**：账号级到期数据已经在库里（`earliestPackageExpiry` / `earliestPackageRemaining` / `quotaCheckedAt`，由 `auth.js` 的 SWR 维护），模型级排序直接复用即可，**不需要新建配额快照体系**。力度按「同档内优先」，不允许跨档降级。 |
| 是否存在前置阻塞 | **有，且是 P0**：`optimizeCandidates` 在请求路径上已经没有调用点，冷却记录、冷却剔除、规则引擎、`[PREFILTER]` 追踪在生产里全部不生效。根因见第 2 节。 |
| 与规则化方案的关系 | **正交但共享冷却表与排序入口**：本文是「路由决策层」（模型排序 + 额度加权 + 决策门控），规则化方案是「错误处理层」（签名 → 规则 → 冷却/降权 → AI 归纳）。P0 接线是规则化方案 Phase 1 生效的前提，且必须是其第一个 commit。 |

---

## 1. 日志复盘（数据）

### 1.1 采样窗口

| 指标 | 值 |
| --- | --- |
| 请求数 | 35 次 / 14 分 35 秒（约 2.4 次/分） |
| 决策模型 | `codiv/openjev-0.1`，每次请求 1 次决策调用 |
| 候选数 | 恒定 **23**，全程未变化 |
| 成功路由结果 | 34 次全部 = `qwc/deepseek-v4-pro` |
| 决策超时降级 | 1 次（20:42:27） |
| 置信度分布 | 0.87–0.88（18 次，前期）→ 0.71–0.72（后期）→ 0.80–0.83（20:51 一波）→ 0.71–0.72 |
| runner-up | 在 `qdc/qmodel_latest`（0.16–0.18）与 `quwork/deepseek-v4-pro`（0.06–0.08）之间漂移，argmax 从未变化 |
| TTFT | 659 / 1071 / 1076 / 1442 / 2567 ms |
| 输入缓存命中 | 30464/30629、30848/30884、30976/31939、33152/33269、33792/34545 ≈ **97%–99.9%** |

### 1.2 有效的一面

- 35/35 请求最终成功，无 5xx，决策链路没有把可用性拖下水。
- TTFT 与缓存命中说明「集中到同一模型」保住了上游 prompt cache：30k 输入里 30k 命中。**这是当前设计的真实收益，任何新方案必须继续保留缓存亲和项。**

### 1.3 无效的一面

1. **区分度为 0**：23 个候选稳定输出同一个 id。`conf` 从 0.88 掉到 0.71、runner-up 在换人，说明决策模型内部在犹豫，但结论没变过。这等价于把组合钉死在一个模型上，而不是「按请求选模型」。
2. **每请求白付一次决策调用**：14.5 分钟 35 次，且 payload 每次携带 23 行成员卡（`open-sse/services/combo/router.js:86-118`），换来的信息量是常量。
3. **唯一一次降级的代价是 124 秒**：
   - `20:42:27` 决策预算耗尽 → `CHAT Combo "autoModel" router degraded → fallback order`；
   - 按配置顺序试 `qd/qmodel_38max` → `20:43:28` 才拿到 429（阻塞约 61s）；
   - 再试 `qdc/qmodel_latest` → `20:44:30` 拿到 429（阻塞约 61s，另一个账号锁 300s）；
   - 第三位 `qwc/deepseek-v4-pro` 在 `20:44:30 → 20:44:31` 成功（1s）。
   → 降级路径完全不做冷却/额度感知，直接用配置顺序（由 P0-2 修复）。
4. **决策卡看不到限流与额度**：成员卡只有能力与 flaky 健康度，所以它天然不会回避刚 429 的模型。

### 1.4 日志里暴露的两个实现问题

1. **超时后仍打成功日志**：`20:42:27` 已打印 `degraded`，`20:42:34` 又打印一条
   `router: codiv/openjev-0.1 → qwc/deepseek-v4-pro of 23 candidates (conf 0.71, next ...)`。
   这是那次超时决策的**迟到完成日志** —— `withDecisionTimeout`
   （`src/sse/handlers/comboRouter.js:80-96`）用 `Promise.race` 只放弃返回值，没有取消内部执行、
   也没有抑制内部日志。后果是日志自相矛盾（降级与成功同时出现），排障时会被误导。
   该问题已被 `optimizer-routing-remediation.md`（现 `docs/zh-CN/archive/optimizer-routing-remediation.md`）的 **R-03** 记录，但尚未落地。
2. **`optimizerRisks` 是死参数**：`comboRouter.js:118` 把它作为第 4 个实参传入，
   而 `buildRouterDecisionPayload(body, candidates, modelInfoResolver)` 只声明 3 个形参
   （`open-sse/services/combo/router.js:77`），第 4 个被静默丢弃。对应 **R-04**。

---

## 2. 前置阻塞（P0）：前置过滤在请求路径上已断线

### 2.1 事实

| 检查 | 结果 |
| --- | --- |
| `src/` 中 `optimizeCandidates` 的生产调用点 | **0**（仅测试引用） |
| `src/` 中 `modelRateLimitPolicy` 的引用 | **0** |
| `git grep HEAD -- src/sse/handlers/chat.js` 中的 `optimizerRuntime` | **无匹配** |
| `src/sse/handlers/chat.js` 的四处 `handleComboChat` 调用（`:245`/`:270`/`:295`/`:371`） | 均未传 `modelRateLimitPolicy` / `ruleEngine` / `optimizerDeferredModels` |
| 日志中的 `[PREFILTER] req=` 行 | 0 行 |
| 日志中的 `Skip ... rate-limit cooldown` 行 | 0 行（20:44 出现两次 429 之后，候选数仍为 23） |

### 2.2 根因

`git` 取证链条：

1. `860ddb44`（feat(optimizer)）曾把 `optimizeCandidates` 接进 `src/sse/handlers/chat.js`，共 4 处调用；
2. `bbd5cb3f`（`merge: upstream v1.8.8 into local/optimizer-v1.8.8`）是唯一一次改动该文件的合并提交；
3. 该合并的两个父提交分别含 **4 处** / **0 处** `optimizeCandidates`，合并结果 **0 处**。

→ 合并时 `chat.js` 的冲突以「取上游整份文件」的方式解决，宿主的优化器接线被静默抹掉。
这与根 `AGENTS.md` 明令禁止的「禁止用整文件取旧版的方式解决冲突」是同一类事故
（本次发生在 `src/`，不受 `open-sse/` 白名单强制，但原则一致）。

### 2.3 连锁后果（与用户观测到的现象逐一对应）

| 断点 | 后果 | 对应现象 |
| --- | --- | --- |
| `modelRateLimitPolicy` 为 `null` | `open-sse/services/combo.js:716` 的 `recordModelRateLimit` 被 `?.enabled` 挡住 | 冷却表永远为空 |
| 同上 | `combo.js:585` 的成员级冷却复查永不成立 | 候选数恒为 23 |
| `ruleEngine` 为 `null` | `combo.js:732` 的 `evaluateRoutingError` 空转 | 未知签名队列永不写入 → 「报错自动生成规则」不可能生效 |
| 无 `optimizerDeferredModels` | 降级 fallback 直接用配置顺序 | 20:42:27 那次烧掉 124 秒 |
| 无 `beginTrace` | `[PREFILTER]` 不输出 | 面板「请求追踪」为空 |

> 补充：`evaluateRoutingError` 的产物只有一条出口 —— `optimizerRuntime.js:442-447` 的
> `onResult` → `handleRuleEngineOutcome`。而该 `ruleEngine` 运行时 **只由 `optimizeCandidates`
> 构造**（`optimizerRuntime.js:429-449`）。因此「接线缺失」= 「规则引擎整体不工作」。

---

## 3. 方案设计

### 3.1 P0：把接线按当前代码结构补回（不改 `open-sse/`）

**目标**：让冷却、规则引擎、前置追踪在真实请求上生效；修复 R-03 的迟到日志；删除 R-04 的死参数。

**改动点（全部在 `src/`）**：

| 文件 | 改动 |
| --- | --- |
| `src/sse/handlers/chat.js` | 组合分支、适配器分支、递归分支三处补回 `optimizeCandidates(...)`；用返回值替换 `augmentedModels`；把 `optimized.primary` 作为 `routerCandidates`；把 `optimized.excluded` 映射为 `optimizerDeferredModels`；把 `optimized.rateLimitPolicy` 与 `ruleEngine` 传入 `handleComboChat`；**降级路径同样使用 `optimizedModels`（P0-2）** |
| `src/sse/handlers/comboRouter.js` | 删除第 4 个死实参（R-04 方案 B）；`withDecisionTimeout` 增加 `abandoned` 标志：预算到点即置位并写一条 `log.warn`，内部 `decisionOnce` 完成时检查标志，已放弃则不打印成功日志、不写成功记账（R-03 最小修法） |

**P0-2 降级路径也必须走 `optimizeCandidates`（评审补充）**

当前降级路径（决策超时 / 无可用凭据 / 越界答案）在 `chat.js` 里直接 `fall through` 到
`handleComboChat({ models: augmentedModels, ... })`，用的是原始配置顺序——这正是 20:42:27
烧掉 124 秒的原因。接线时必须让两条路径共用同一份 `optimized` 结果：

- 主路径（决策成功）：`ordered = [picked, ...optimizedModels.filter(m => m !== picked)]`，
  `routerCandidates = optimized.primary`；
- 降级路径（决策失败/超时）：`models = optimizedModels`（已按冷却剔除、按 L2 排序），
  **禁止**回退到 `augmentedModels` 或原始配置顺序。

验收时需单独覆盖：把决策模型置为不可用（或把 `COMBO_ROUTER_DECISION_TIMEOUT_MS` 调成 1ms），
确认降级请求的候选数已剔除冷却成员，且不再按配置顺序撞 429。

**R-03 的分级修法（评审明确）**

- **最小修法（P0）**：`abandoned` 标志解决「日志自相矛盾」与「迟到成功仍记账」。
- **彻底修法（后续，P2 可选）**：用 `AbortController` 取消内部 HTTP 请求，省掉被放弃决策的
  token 消耗。`open-sse/handlers/systemoneCore.js` 目前没有 `signal` 入参且受白名单约束，
  需要单独走书面方案，**本期不做**，避免评审时被反复追问。

**与规则化方案的衔接（评审交叉点 3）**

`ruleEngine` 运行时只由 `optimizeCandidates` 构造（`optimizerRuntime.js:429-449`），
P0-1（`chat.js` 接线）必须是规则化方案 Phase 1 的**第一个 commit**；
本 P0 验收标准第 3 条（未知签名队列出现新条目）即为其生效证据。

**不改**：`open-sse/` 任何文件（P0 纯宿主）。

**参照物**：上述接线在 `860ddb44` 中已有完整实现，把它当**逐段参考**重放，
不得用「整份文件取旧版」的方式恢复（那会连带回滚该文件此后的所有上游修复）。

**验收标准（缺一不可）**：

1. 日志出现 `[PREFILTER] req=…` 摘要行，且含候选数 / 可用数 / 首选；
2. 制造一次下游 429 后，下一个请求出现 `Skip <model>: rate-limit cooldown, retry in Ns`，
   且决策行 `of N candidates` 中的 N 小于原始候选数；
3. 规则引擎的未知签名队列出现新条目（此前恒空）；
4. 关闭 `autoOptimizer.enabled` 后行为与今天完全一致（零回归）；
5. `npm run check:open-sse` 通过（预期无 `open-sse/` 差异）；
6. 决策超时后，日志只出现 `degraded`，**不出现**迟到的 `router: xxx → yyy` 成功日志（R-03 最小修法）；
7. 删除 `optimizerRisks` 第 4 实参后，`buildRouterDecisionPayload` 输出不变（R-04）；
8. 把 `COMBO_ROUTER_DECISION_TIMEOUT_MS` 调成 1ms 强制降级，降级请求的候选数已剔除冷却成员，
   不再按配置顺序撞 429（P0-2）。

**风险与回退**：单 commit，`git revert` 即恢复今天的「无过滤」状态；
运行时还可通过 `rateLimitCooldownEnabled=false` 关闭过滤、仅保留记录。

---

### 3.2 P1：冷却下沉到模型级（`open-sse/` 白名单内文件）

**现状**：冷却状态严格以 `provider` 为键（`modelRateLimitCooldown.js:327`），
`inspectModelRateLimits` 命中即整组剔除（`:462-507`）。`lastModel` 只用于截断护栏与展示，
不参与过滤。账号层已经是模型级（日志中的 `modelLock_qmodel_38max` / `modelLock_qmodel_latest`）。

**为什么值得做（用日志说话）**：同一时刻 `qmodel_38max` 锁 60s、`qmodel_latest` 锁 300s。
供应商级聚合只能二者取一：
- 取长 → 把 300s 强加给本来 60s 就恢复的模型，白白丢容量；
- 取短 → 提前放行仍在限流的模型，再次撞 429。

**设计（最小改动）**：

| 项 | 设计 |
| --- | --- |
| 记录结构 | 保留现有 provider 级 `expiresAt`，新增 `modelUntil: { "<provider>/<model>": expiresAt }` |
| 默认 scope | **provider**（行为不变，避免碎片化） |
| 降级为 model scope 的准入 | 仅当上游错误文本/响应体**明确点名模型**，且提取出的模型在候选集内（识别规则见下） |
| 匹配顺序 | **provider 级 `expiresAt` 优先**：命中 → 整组剔除（覆盖一切 model 级）；未命中 → 查 `modelUntil`（只剔该模型）；都未命中 → 放行 |
| 统计口径 | `consecutive` / `total` / `lastIntervalMs` 仍按 provider 聚合，面板与退避语义不变 |
| 不动 | `rule.provider` schema、`ruleMatcher` |

**冷却优先级（评审要求明确：强信号覆盖弱信号）**：provider 级限流是「整体不可用」，
model 级是「局部不可用」。若两者同时在窗口内，必须走 provider 级整组剔除，**不能**因为
先命中 `modelUntil` 而放行同供应商其他模型（否则会撞回 429）。`inspectModelRateLimits` 的
判定顺序固定为：

```
1. 查 provider 级 expiresAt → 命中 → 整组剔除（覆盖一切 model 级）
2. 未命中 → 查 modelUntil → 命中 → 只剔该 model
3. 都未命中 → 放行
```

**`extractModelFromError` 必须放引擎层（评审明确）**

放 **`open-sse/services/errorSignature.js`**，与 `normalizeErrorSignature` 同文件导出，签名：

```
extractModelFromError(errorText, body, candidates) → 完整模型 id | null
```

理由：`errorRouter.evaluateRoutingError`（引擎层）要在匹配规则时决定写哪一级 scope，
`recordModelRateLimit` / `recordRuleCooldown` 也在引擎层；宿主层无法被引擎反向依赖
（根 `AGENTS.md` 边界）。该文件已在 `open-sse/` 白名单内，无需新增审批。

**准入识别规则（评审补充 + 修正：用候选集反查，不用 `/model[_\s-]?(\w+)/i`）**

> 原正则对新命名模型会提取错：`qmodel_latest` 会被匹配成 `latest`，而候选集里是
> `qmodel_latest` / `qdc/qmodel_latest`，`latest` 匹配不上。因此**改为候选集反查**：
> 候选集是已知的，拿候选集的模型段去测错误文本，比从文本提取更可靠。

满足其一才降级为 model scope：

- a) **候选集反查**：对每个候选 `c` 取 `modelPart = c.split("/").pop()`，用
  `new RegExp(escape(modelPart), "i").test(errorText)` 命中 → 取该候选；
  **多命中取最长 modelPart**；长度相同时取错误文本中**最先出现**者；仍相同取候选集顺序靠前者
  （子串场景自动正确：如 `qmodel` 与 `qmodel_latest`，文本只含 `qmodel` 时只有短者命中）；
- b) 响应体 JSON 有 `model` / `model_id` 字段且归一化后等于某候选的 `modelPart` 或完整 id；
- c) 错误文本命中点名模式（`is still queued`、`model ... busy`、`model ... unavailable`）时，
  再用 a) 的候选集反查锁定具体模型；反查不到 → 不降级。
  **c) 是 a) 的收紧条件**：a) 是独立反查，只要文本里出现候选模型名就走 model scope，存在
  「文本恰好包含模型名但并非限流场景」的误判；c) 要求先有点名模式确认，才允许走同一套反查，
  属于更严格的一档。两者共用同一个反查实现，差别只在是否设前置门。

不满足任一条 → 回退 provider scope（现状不变）。

**`recordModelRateLimit` / `recordRuleCooldown` 的 API 变更（评审要求明确）**

现有签名首参是模型 id（provider 由 `normalizeRateLimitProvider` 解析），变更只在 `details`：

```js
// 现有
//   recordModelRateLimit(model, details)   // 首参如 "qdc/qmodel_latest"
//   recordRuleCooldown(model, details)     // errorRouter 的 cooldown 动作调用
// 变更后：details 新增 scope 与 model
recordModelRateLimit(model, {
  ...原有字段,
  scope: "provider" | "model",   // 新增，默认 "provider"
  model: "qmodel_latest",         // scope="model" 时必填；缺省从首参解析出的模型段
});
```

- `scope` 由 `extractModelFromError` 的判定结果传入，**不是**调用点自行判断；
- **两个调用点共用同一套 scope 判定**：`errorRouter.evaluateRoutingError`（规则路径）与
  `combo.js` 的 429 路径（`recordModelRateLimit`）都传 `scope` / `model`；
- `scope="model"` 时写入 `modelUntil["<provider>/<model>"]`，不写（或只按 provider 聚合统计）；
  `scope="provider"` 时行为与今天完全一致（写 provider 级 `expiresAt`）。

**与规则化方案的分工（评审交叉点 1）**：规则引擎命中 `cooldown` 动作时，写哪一级由**错误文本**
决定——点名模型 → 写 model scope；未点名 → 写 provider scope（现状不变）。
`extractModelFromError` 是两者共用的唯一判定入口，避免「规则路径」与「429 路径」对 scope 各写一套。

**为什么规则引擎不下沉**：规则来自慢性/模式信号（跨天、跨请求累积），其业务语义本就是
「这个供应商整体不稳」，强行降到模型级会让规则数量爆炸且难以解释。
与既有硬约束「限流类信号仅驱动 cooldown 冷却，不生成持久 avoid 规则」一致。

**验收标准**：

1. 构造「同供应商 A 模型 429、B 模型正常」→ 只有 A 被剔除，B 仍在候选；
2. 构造「错误文本未点名模型」→ 仍按 provider 整组剔除（现状不变）；
3. 面板按供应商聚合展示的数值与今天一致；
4. `consecutive` 在 model scope 下仍累积到 provider 记录上；
5. **provider 优先**：同时存在 provider 级 `expiresAt` 与某模型的 `modelUntil` → 整组剔除，不因先命中 `modelUntil` 放行其他模型；
6. **反查提取**：错误文本含 `qmodel_latest` → 正确锁定候选 `qdc/qmodel_latest`（不得提取成 `latest` 导致漏判）。

**风险与回退**：model scope 可能放过「供应商整体被限流」的场景 → 缓解方式是准入条件必须
依赖「错误文本点名」这一强证据，且 provider 级窗口一旦存在就优先整组剔除（见匹配顺序）。
回退：`git revert`；或将新增准入开关默认关闭。

---

### 3.3 P2：模型级综合排序 + 额度到期加权

#### 3.3.1 关键前提：数据已经有了，不要新建体系

`docs/zh-CN/earliest-expiry-first-architecture.md` 已经实现了账号级「到期优先」：
- SQLite 连接行字段：`earliestPackageExpiry` / `earliestPackageName` / `earliestPackageRemaining` / `quotaCheckedAt`
  （`src/lib/db/repos/connectionsRepo.js:18`）；
- 后台 SWR 刷新（15 分钟陈旧阈值、in-flight 去重、非阻塞）与到期排序在
  `src/sse/services/auth.js:526`、`:607-620`、`:838`；
- 到期提取算法 `open-sse/services/usage/expiryExtractor.js`，已内置三条重要护栏：
  跳过耗尽的一次性包、跳过已过期的行、储值余额不冒充百分比。

因此 P2 **只需要把账号级信号提升为供应商级权重**，再参与组合候选排序。
**不需要**新建 `quotaSnapshot.js`，也**不应该**在请求路径同步查询上游账单接口
（TTFT 雪崩 + 触发上游风控，原文档第 2 节已论证）。

> 注：`/api/usage/quotas` 的缓存是路由模块内的 `Map`（`src/app/api/usage/quotas/route.js:34-40`），
> 只服务 UI，不能作为排序数据源；排序应读 SQLite 的上述字段。

#### 3.3.2 四层管线

| 层 | 作用 | 数据 |
| --- | --- | --- |
| **L0 硬过滤** | 冷却中（provider 级优先，其次 model 级）、账号全锁、额度耗尽 → 出局；仅「全冷却且允许兜底」时保留 | `inspectModelRateLimits` + 账号锁摘要 + **账号级聚合余量 / 一次性包耗尽判定**（见下） |
| **L1 能力门槛** | 综合评分低于本次请求档位下限的直接出局，防止为花额度而降级 | `settings.modelScores[model].composite`（`settingsRepo.js:51`） |
| **L2 加权和** | 见下表 | 2a：能力 + 缓存 + 健康；2b：再加余量 + 过期 |
| **L3 决策模型** | **仅当** top1 与 top2 分差 < `margin`（建议 0.08）或请求存在能力歧义（工具/视觉/超长上下文）时才调用，且只喂 top-K（5–8） | 现有 `runRouterDecision` |

**L0 的「额度耗尽」判定（四轮定稿，替代 v3 的 `earliestPackageRemaining <= 0`）**

`earliestPackageRemaining` 是「**全程最小的存活剩余**」，不能直接当「账号耗尽」标志，有两个反例：

| 场景 | `earliestPackageRemaining` | v3 判定 | 正确判定 |
| --- | --- | --- | --- |
| 一次性包耗尽 + 另一包 50% | 50（耗尽包被跳过） | 放行 ✓ | 放行 ✓ |
| 周期窗口（5h 桶）耗尽 + 周桶 50% | **0**（周期窗口耗尽仍进入最小值追踪） | **误判为耗尽 → L0 剔除** | 应放行（等重置，不是耗尽） |
| 所有一次性包耗尽、无周期窗口 | `null`（无存活包） | `null <= 0` 为 false → 误放行 | 应剔除 |
| 只有储值余额且余额 > 0（`isCreditBalance:true`） | `null`（规则 6：余额不冒充百分比） | v4 代码误判为「无存活包」→ **误剔除** | 应放行（余额充足） |

> 周期窗口耗尽 ≠ 死亡（`expiryExtractor` 规则 3 例外），把它判成耗尽会让该账号整组模型
> 被 L0 硬剔除，比保留更糟。L0 是硬过滤，误判代价直接是可用性下降。

L0 判定改用**账号级聚合**，`earliestPackageRemaining` 与 `earliestPackageExpiry` **只用于 L2**
（余量项 / 过期紧迫项），**不得用于 L0**：

```js
// 账号级额度耗尽判定（L0 专用）
function isAccountQuotaExhausted(connection) {
  // 1) 储值余额 > 0 → 不耗尽（必须最先判，优先于「无存活包」）
  if (connection.creditBalance > 0) return false;
  // 2) 所有一次性包耗尽且无周期窗口 → 耗尽
  if (connection.earliestPackageRemaining == null
      && !connection.hasRecurringWindow
      && !(connection.creditBalance > 0)) return true;
  // 3) 账号级聚合余量 <= 0（只对有分母的包）→ 耗尽
  const aggregate = connection.aggregateRemainingRatio;
  if (aggregate != null && aggregate <= 0) return true;
  // 4) 周期窗口不判耗尽（等重置），只交给 L2 排序
  return false;
}
```

**字段语义（必须写进实现）**：

- `aggregateRemainingRatio`：**只对有分母的包计算**（`sum(remaining)/sum(total)`，排除
  `isCreditBalance: true` 的行）；账号无任何有分母的包时为 `null`；
- `creditBalance`：储值余额（钱/币/积分），单独判定，**不参与** `aggregateRemainingRatio` 计算；
- `hasRecurringWindow`：账号是否存在 `recurring: true` 的周期窗口；
- 储值余额 > 0 的账号即使 `earliestPackageRemaining == null` 也**不得**被判为耗尽
  （这是 v4 的缺口：`null` 同时表示「无存活包」与「唯一存活包是储值余额」两种语义）；
- **三字段必须一起落库（评审补充）**：`aggregateRemainingRatio` / `hasRecurringWindow` / `creditBalance`
  必须**同一次迁移 / 同一刷新路径**写入，不允许部分落库。任一字段为 `undefined`（未落库）时，
  L0 走兜底口径（不判额度耗尽），**不做「部分可用」的折中判定**——例如只落了 `creditBalance`
  而 `hasRecurringWindow` 缺失时，`!undefined` 为 true 会让「有周期窗口的账号」被误判为耗尽。

**现状核验**：`connectionsRepo` 目前**没有** `aggregateRemainingRatio` / `hasRecurringWindow` /
`creditBalance` 字段（已检索确认）。因此实现时二选一：

- 首选：在 P2b 落库这三个字段（由 `auth.js` 的 SWR 刷新 / usage 解析时写入 SQLite 连接行）；
- 退而求其次（字段暂缺时的兜底口径）：L0 **只用**「所有一次性包耗尽且无周期窗口」这一条，
  `earliestPackageRemaining` 完全不参与 L0；周期窗口耗尽交给 `expiryExtractor` 规则 3 例外处理，
  `connectionsRepo` 若暂时无法区分"有无周期窗口"，则 L0 不判额度耗尽（宁可不剔，也不误剔）。

**兜底期间的行为（明确，避免误读为「全放行」）**：兜底期间 L0 不判额度耗尽，额度耗尽的账号
可能被选中 → 上游返回 429 → 进入冷却 → 后续请求被 L0 的**冷却路径**剔除。代价是一次 429，
可用性可接受；等三个字段落库后切换为精确判定，不再依赖冷却兜底。

无论采用哪种，**`earliestPackageExpiry` / `earliestPackageRemaining` 都不再出现在 L0 判定里**。

**L2 排序器的位置（二轮评审点 4，必须写进实现）**：L2 **不是**独立的排序函数，也不插在
`optimizeCandidates` 之后，而是 `optimizeCandidates` 内部的新阶段——顺序为
「冷却剔除（含 L0）→ L1 能力门槛 → L2 加权排序 → 返回 `{ models, primary, excluded }`」：

- 它改变 `models` 的次序（即传给 `routerCandidates` 的数组），`primary` 是 L2 之后的 top1；
- `excluded` 是 L0/L1 淘汰的模型（冷却、账号锁、能力门槛不达标）；
- `ruleEngine` 运行时仍由 `optimizeCandidates` 构造，不变。

违反这条（把 L2 做成外部后置排序）会绕过冷却剔除与规则引擎注入。

**L2 权重分两阶段上线（评审修正 1）**：额度相关两项合计 0.40，直接上线会让同档内排序大幅偏向额度；
且 2a 与 2b 同时引入两个变量无法归因。因此采纳保守路线：

| 因子 | 2a 默认 | 2b 默认 | 取值 | 来源 |
| --- | --- | --- | --- | --- |
| 能力 | **0.55** | 0.40 | `composite / 100` | `settings.modelScores` / 评估记录 |
| 缓存亲和 | **0.30** | 0.15 | 5 分钟内该模型成功过 = 1；否则按 `lastSuccessAt` 线性衰减 | `recordModelRateLimitSuccess` 的 `lastSuccessAt` |
| 健康 | **0.15** | 0.05 | 7d successRate / dashboard score | `resolveMemberHealth`（`comboRouter.js:56-70`） |
| 额度余量 | — | 0.20 | 供应商账号聚合 `sum(remaining)/sum(total)`（只算有分母包）；无有分母包但 `creditBalance > 0` 时用 `min(1, creditBalance / creditBalanceThreshold)`；两者都无 → 该项权重归零 | `connectionsRepo` |
| 过期紧迫 | — | 0.20 | 仅对**未耗尽的赠送/一次性包**生效：`clamp(1 - hoursLeft / 72, 0, 1)` | `earliestPackageExpiry` |

- **2a**：只上「能力 + 缓存亲和 + 健康」三因子，先验证基本盘不退化；
- **2b**：2a 观察一周、选择质量无改善后，再把额度两项按 2b 权重加入。

**L2 余量项在储值余额账号的取值（评审补充）**：储值余额账号的 `earliestPackageRemaining` 为
`null`（`expiryExtractor` 规则 6：余额不冒充百分比），且余额无分母、不能直接归一化到 0–1。
因此余量项取值规则固定为：

1. 有有分母包 → `sum(remaining) / sum(total)`；
2. 无有分母包但 `creditBalance > 0` → `min(1, creditBalance / creditBalanceThreshold)`，
   阈值 `creditBalanceThreshold` 可配置（建议默认 1000）；
3. 两者都无 → 余量项**权重归零**（只用能力 / 缓存 / 健康），**不得把 `null` 当 0 处理**。

**混合账号场景：缺数据项必须对单个候选重归一化（逐项判定，分母按「缺失哪些项」算）**

场景：同一 provider 下 A 有订阅包（余量 0.8、过期有数据）、B 只有储值余额（折算余量 0.5，
**但无 expiry → 过期项也缺**）、C 两者都无（字段未落库 / 新账号）。**每个候选独立判断哪些项有数据**：

- **A**：五项齐全，分母 1.00，不缩放；
- **B**：缺「过期」（0.20），分母 = 0.80（能力 0.40 + 缓存 0.15 + 健康 0.05 + 余量 0.20）→ 各项除以 0.80：
  能力 0.50、缓存 0.1875、健康 0.0625、余量 0.25；
- **C**：缺「余量」+「过期」（0.20 + 0.20），分母 = 0.60（能力 0.40 + 缓存 0.15 + 健康 0.05）→ 各项除以 0.60：
  能力 0.6667、缓存 0.25、健康 0.0833。

> 修正：v7 曾把「只缺余量」的示例写成 0.60 分母，这是错的——只缺余量时分母应为 **0.80**
> （过期项 0.20 仍在，要一起参与缩放：能力 0.50、缓存 0.1875、健康 0.0625、过期 0.25）；
> 0.60 只用于「余量 + 过期**同时**缺失」（如 `quotaCheckedAt` 陈旧）。

规则固定为：**对每个候选，按缺失项逐项判定；有数据的项按 原权重 / 剩余权重之和 缩放，
缺数据项计 0**，保证所有候选满分一致、分数可比。**不得**直接置 0 而不归一化。

**同一套重归一化也适用于 `quotaCheckedAt` 陈旧**（§3.3.4 护栏 2：余量项与过期项同时归零）——
分母为 0.60，按能力 / 缓存 / 健康原比例缩放至和为 1.00，而不是让陈旧账号的满分变低。

**设计取舍（必须写明）**：重归一化的语义是「缺数据不压低」，它让缺数据候选与有数据候选在同档内
公平比较，**但不保证**缺数据候选不因其他项权重放大而占优。例如同档 A（各项 0.5，五项齐）得 0.50，
C（缺余量、过期 1.0，其余各项 0.5）缺余量 → 分母 0.80，缩放后权重为
能力 0.50、缓存 0.1875、健康 0.0625、过期 0.25，得分
0.50×0.5 + 0.1875×0.5 + 0.0625×0.5 + 0.25×1.0 = **0.625**，C 反而更高——这不一定是错的
（A 的余量数据也可能陈旧）。

> 修正：v8 该示例曾写作 0.6875，为算错值（对不上任何权重口径）；按 0.80 分母的正确结果应为 **0.625**
> （0.25 + 0.09375 + 0.03125 + 0.25）。方向不变（0.625 > 0.50，C 仍反超）。
若观察中发现缺数据候选因重归一化获得不当优势，后续可对缺数据候选取「同档中位分」或加轻微折价
（**观察项，本期不做**）。

**额度到期不生成规则（评审交叉点 2，必须写进实现）**

> 额度到期是排序因子，不生成 `optimizerActions` 规则，不触发 AI 归纳，不进入规则生命周期。
> 它只在 L2 加权和里改变候选次序。

规则表里的规则只能来自错误信号，不得从额度状态派生；否则「额度快到期」会被误做成一条
`avoid` 规则，污染规则表与生命周期（分段衰减 / 归档 / 7 天冷却期）。

#### 3.3.3 「过期优先」的力度：同档内优先（按用户决策）

- 过期紧迫项**只在同一能力档内改变次序**。档位沿用既有定义：高档 80–89、中档 70–79、低档 60–69。
- 跨档一律不因过期紧迫而越级：L1 已经先把「低于请求档位下限」的模型排除，
  L2 的过期项只能在剩余同档候选间翻盘。
- 若某供应商同时存在「快过期且未耗尽」与「较晚到期」的包，取**最快到期的存活包**作为该供应商的紧迫值
  （与 `extractEarliestPackageExpiry` 的口径一致，避免幽灵倒计时）。

#### 3.3.4 护栏（必须写进实现，否则会翻车）

1. **同档内限制**：过期紧迫不得跨档翻盘；同档内也需保证能力分差不超过 15 分才允许翻转。
   （评审注：15 分窗口偏宽，2b 上线前用回放数据确认是否收窄到 8–10 分。）
2. **新鲜度归零**：`quotaCheckedAt` 超过 10 分钟（或为空）→ 过期项与余量项权重同时归零，
   剩余能力/缓存/健康**按单个候选重归一化**至和为 1.00（见 §3.3.2，保证分数可比）。宁可不用，也不能按陈旧余额决策。
3. **优先级固定**：冷却/账号锁（L0）永远高于过期紧迫；L1 能力门槛永远高于过期紧迫。
4. **可解释日志**：每次排序输出一行，含 terms 明细、最终 pick、被 L0/L1 淘汰的模型与原因；
   沿用 `[PREFILTER]` 的叙事风格，确保「它到底有没有生效」可被事后验证。
5. **兜底不空转**：全部候选被 L0 淘汰且允许兜底时，回落到原顺序，绝不返回空列表导致 503。

#### 3.3.5 L3 的收益（可直接量化）

当前每请求 1 次决策调用（14.5 分钟 35 次）。引入 margin 门控后：
- 分差明显时直接走 top1，**省掉该次决策调用**与其输入 token；
- 仅在真正难以区分时调用，且候选从 23 降到 5–8，payload 更短；
- 决策价值回升：一次「有信息量」的选择，而不是恒定答案。

**验收标准**：

1. 同一请求在额度数据未变化时，pick 稳定（不抖动）；
2. 构造「A 模型额度 6 小时后过期、B 模型同档但 30 天后过期」→ A 排前（2b）；
3. 构造「A 模型低一档但额度 2 小时后过期」→ A **不**越过 B（同档内优先，2b）；
4. `quotaCheckedAt` 置为 30 分钟前 → 排序退化为能力/缓存/健康三项；
5. L0 淘汰的模型在日志中可见，且候选数随之下降；
6. 分差 ≥ margin 的请求不再出现决策调用记录；
7. **决策调用率**：观察 N 次请求，统计 `router:` 行数 / 总请求数，目标 **< 30%**
   （即 ≥ 70% 请求不调决策模型）；这是「决策模型是否还被滥用」的可验证指标，不靠感觉；
8. **L0 额度耗尽边界**：周期窗口（5h 桶）耗尽 + 周桶 50% → 该账号**不被** L0 剔除；
   所有一次性包耗尽且无周期窗口 → 被 L0 剔除；`earliestPackageRemaining`/`earliestPackageExpiry`
   不出现在 L0 判定路径中；
9. **储值余额边界**：账号只有储值余额且余额 > 0 → **不被** L0 剔除；储值余额 ≤ 0 且无其他存活包
   → 被 L0 剔除；
10. **字段部分落库**：三字段任一为 `undefined`（例如只落了 `creditBalance`、缺 `hasRecurringWindow`）
    → L0 走兜底口径不判耗尽（不得误剔）；
11. **储值余额的 L2 余量项**：仅有储值余额且 `creditBalance = 500`、阈值 1000 → 余量项取 0.5；
   无有分母包且无储值 → 余量项权重为 0（不把 `null` 当 0）;
12. **混合账号可比性**：A 余量 0.8（五项齐，不缩放）、B 储值 0.5（缺过期 → 分母 0.80）、
   C 余量/储值均无（缺余量+过期 → 分母 0.60）→ 各候选逐项重归一化后满分均为 1.00、分数可比，
   不得因缺数据被系统性压低；只缺余量时分母为 0.80（不是 0.60）；`quotaCheckedAt` 陈旧时同理。

**风险与回退**：
- 风险：加权可能让「便宜但弱」的模型长期占位 → 由 L1 能力门槛 + 同档约束兜住；
- 风险：额度权重导致模型抖动 → 由缓存亲和项与 margin 门控抑制；
- 风险（二轮评审问题 3）：margin 门控把决策调用从「每请求必调」改为「< 30% 才调」，
  可能影响决策模型的预热 / cache 命中，以及「历史行为一致性」——若 L2 排序与决策模型偏好有偏差，
  实际选中模型会变化。**观察一周后再决定是否调整 margin**，不直接锁死默认值；
- 回退：权重与开关全部走 `settings`，关掉即回到「纯能力排序」；
  排序器为纯函数，单 commit 可 revert。

---

## 4. 排期建议（整合两份文档）

| 顺序 | 任务 | 来源 | 触及边界 | 理由 |
| --- | --- | --- | --- | --- |
| **P0-1** | 修 `chat.js` 接线（4 处 `optimizeCandidates`） | 本文 P0 | 仅 `src/` | 规则化方案生效的前提 |
| **P0-2** | 降级路径也走 `optimizeCandidates` | 本文 P0 补充 | 仅 `src/` | 修 124 秒代价 |
| **P0-3** | R-03 迟到日志最小修法（`abandoned` 标志） | 本文 P0 | 仅 `src/` | 日志自相矛盾 |
| **P0-4** | 删 R-04 死参数（`optimizerRisks`） | 本文 P0 | 仅 `src/` | 无争议 |
| **P1-1** | 规则化方案 Phase 0 地基（表合并 / 简单匹配器 / 冲突矩阵） | 规则化方案 | 视原方案 | 与 P0 并行 |
| **P1-2** | 模型级冷却 `modelUntil` + `extractModelFromError` 准入（含 `scope`/`model` 参数变更、provider 优先） | 本文 P1 | `open-sse/services/errorSignature.js`、`modelRateLimitCooldown.js`、`errorRouter.js`、`combo.js`（均白名单内） | 依赖 P0 接线 |
| **P2a** | L2 保守三因子（能力 + 缓存 + 健康），作为 `optimizeCandidates` 内部新阶段 | 本文 P2 修正 1 | `src/lib/optimizer/` + `src/sse/services/optimizerRuntime.js` | 先验证基本盘 |
| **P2b** | L2 加额度项 + L3 margin 门控 + 决策调用率验收（落库 `connectionsRepo`：`aggregateRemainingRatio` / `hasRecurringWindow` / `creditBalance`） | 本文 P2 | 同上 + `chat.js` + `connectionsRepo.js` | 观察一周后 |
| **P3** | 规则化方案 Phase 2/3（AI 归纳 / 冷启动） | 规则化方案 | 视原方案 | 依赖 P0 接线 |
| 观察 | 首个候选上游排队阻塞约 61s 才拿到 429，单独评估 executor 的排队重试上限 | 日志观察 | `open-sse/executors/` | 单独立项，不阻塞主线 |

**关键路径**：P0-1 → P1-2 → P2a → P2b。规则化方案的 Phase 0 地基可与 P0 并行，
但 Phase 1 的实时匹配必须等 P0-1 修完才有意义。P0-2/P0-3/P0-4 与 P0-1 同批次，
建议各自独立 commit 便于回退。

---

## 5. 与既有评审 / 规则化方案的关系

| 本文条目 | 既有条目 | 关系 |
| --- | --- | --- |
| 迟到成功日志 | R-03（决策失败不记账、8s 超时不 abort） | 同一根因；本文 P0 只做最小修法（`abandoned`），彻底修法（AbortController）留后续 |
| `optimizerRisks` 死参数 | R-04 | 同一问题，本文采纳方案 B（删除） |
| 账号级 429 升级为供应商级 | R-01（已修） | P1 的 model scope 是其延续，不推翻既有结论 |
| 冷却成员被删除而非后置 | R-05 | P2 的 L0 需要 `coolingModels` 可见，与 R-05 第 1 条一致 |
| `[PREFILTER]` 追踪 | R-07/R-18 | P0 接线后追踪才会真正产生数据 |
| P1 模型级冷却 | 规则化方案 cooldown 动作（**交叉点 1**） | 共用 `extractModelFromError` 判 scope：点名模型 → model scope，未点名 → provider scope |
| 额度到期加权 | 规则化方案规则生成（**交叉点 2**） | 额度仅为排序因子，不生成 `optimizerActions`、不触发 AI 归纳、不进入规则生命周期 |
| P0 接线 | 规则化方案 Phase 1（**交叉点 3**） | `ruleEngine` 只由 `optimizeCandidates` 构造；P0-1 必须是 Phase 1 第一个 commit |

---

## 6. 待确认项

1. ~~L2 权重是否先做保守版~~ → **已定（评审修正 1）**：先上 P2a 三因子（能力 0.55 + 缓存亲和 0.30 + 健康 0.15），观察一周后再评估 P2b。
2. `margin` 取值（建议 0.08）与 top-K（建议 5–8）：**改为「先观察一周再定值」**，不直接内置死；同时观察决策模型调用率下降后对其 cache 命中与行为一致性的影响（见 §3.3.5 风险）。
3. P1 的 model scope 准入是否需要一个总开关（建议需要，默认开启但可关）。
4. R-03 彻底修法（AbortController 取消在途决策请求）是否纳入 P2 可选范围——当前约定：**留到后续，不在 P0**。

**实现时再定（不阻塞设计定稿）**：

- `handleComboChat` 签名变更（加 `ruleEngine` 参数）——按 `combo.js` 现有签名落地时确认；
- `quotaCheckedAt` 新鲜度阈值 10 分钟 vs SWR 的 15 分钟——留 5 分钟安全边际，实现时确认是否对齐；
- `settings.modelScores` 是否现有字段——实现时核对 `settingsRepo.js:51`；
- `rateLimitCooldownEnabled` 开关是否现有——实现时核对 `settings`。
