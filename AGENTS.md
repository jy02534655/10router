# AGENTS.md

本文件是仓库级的**硬约束**，优先于个人习惯。业务/架构说明见 `CLAUDE.md` 与
`docs/zh-CN/ARCHITECTURE.md`；引擎内部约定见 `open-sse/AGENTS.md`（动 `open-sse/` 前必读）。

## 1. `open-sse/` 是只读引擎，差异受白名单约束

`open-sse/` 是**与供应商无关的路由/翻译引擎**，`src/` 是宿主。两者跨边界改动必须由宿主侧解决。

相对 `origin/main`，`open-sse/` **只允许**存在以下白名单文件的差异（完整名单与判定以
`scripts/check-open-sse-boundary.mjs` 的 `OPEN_SSE_WHITELIST` 为准）：

```
open-sse/services/optimizerPolicy.js
open-sse/services/optimizerProviderAliases.js
open-sse/services/modelRateLimitCooldown.js
open-sse/services/prefilterTrace.js
open-sse/services/combo.js
open-sse/services/errorSignature.js
open-sse/services/ruleMatcher.js
open-sse/services/errorRouter.js
open-sse/executors/traeQuery.js
open-sse/executors/traeToolProtocol.js
open-sse/config/traeConfig.js
open-sse/config/optimizerRules.js
open-sse/config/errorConfig.js
open-sse/executors/index.js
open-sse/providers/registry/index.js
open-sse/translator/concerns/thinkingUnified.js
open-sse/utils/sseConstants.js
open-sse/utils/streamHandler.js
```

2026-12-21 定向新增 `open-sse/translator/concerns/thinkingUnified.js`（用户已签收）：`openai`
线格式的 `applyFormat` 在 `reasoning_effort` 为 `auto` 时原样透传该值，但 OpenAI 的
`reasoning_effort` 枚举（minimal/low/medium/high/xhigh/max，Chat/Responses 一致）没有
`auto`，导致 `openrouter/z-ai/glm-5.3:free` 等上游返回 400 `invalid option`。修复为
`mode:auto` 时省略该字段让上游走默认，与 deepseek/tokenrouter 同类 case 的既有处理一致。
该映射发生在引擎的思考翻译层（`resolveFormat` 决定目标模型是 openai/deepseek/kimi/zai 等
格式后，逐格式翻译 `auto`），宿主的 `handleChat` 只拿到最终 HTTP body，既不知道每次组合
尝试落到哪个模型、也不知道该模型的格式映射，一刀切删除会破坏 kimi→high、claude-adaptive→high
等非 openai 格式的语义，属能力/时序限制而非工程便利。

2026-12-20 定向新增 `open-sse/utils/sseConstants.js` 与 `open-sse/utils/streamHandler.js`
（用户已签收，三项低风险流式修复）：客户端 SSE 响应头补 `X-Accel-Buffering: no` +
`Cache-Control: no-transform`（只动 `SSE_HEADERS_CORS`，不碰面向上游的两组头）；
`STREAM-CANCEL` / `DISCONNECT` 诊断日志改走 `log.line`（保留 `firstByteSeen` /
`keepalivesSent` / `sawUpstreamDone` / `sinceStart` 等字段）；TTFT keep-alive 间隔
5s→1s。这三处都发生在引擎流式管道内部——首字节前的静默窗口、下游 `cancel()` 时序和
发给客户端的响应头由引擎持有，宿主的 `handleChat` 只拿到最终 `Response`，无法在不复制
管道逻辑的前提下修正，属于能力/时序限制而非工程便利。

2026-12-19 定向新增 `open-sse/config/errorConfig.js`（用户已签收）：`ERROR_RULES` 只被
`accountFallback.checkFallbackError` 在引擎内部读取，宿主层拿不到该调用时机，无法在返回后修正
突发保护（`RequestBurstTooFast` / `System protection triggered` / `limit_burst_rate`）的冷却语义；
该文案若落到 `{ status: 429, backoff: true }` 会走指数退避，把几秒即恢复的渠道长时间锁死。
新增规则只带 `BURST_COOLDOWN_MS`（8s）短冷却，**不再**标 `channelScope`：那会在
`channelBlocks` 里另记一本 60s/10min 的账，同一次 burst 出现两套剩余时间（评审 P1-1）。
宿主侧对应的自动分类与短冷却默认值已在 `errorSignature.js` / `errorRouter.js`（白名单内）落地，
`src/sse/services/auth.js` 把 burst 收敛进同一个供应商冷却账本（8s 起、Retry-After 封顶 15s），
与流内 200 burst 同源，且不锁账号。

2026-12-18 定向新增 `open-sse/config/optimizerRules.js`（用户已明确授权）：它是自动规则 TTL/衰减常量的
唯一来源，宿主 `autoRuleWriter.js` 与引擎 `errorRouter.js` 共用，避免 24h/7d 在两处硬编码漂移。

2026-12-17 定向新增错误路由三文件（用户已明确授权）：`errorSignature.js`（错误签名归一化）、
`ruleMatcher.js`（结构化规则匹配）、`errorRouter.js`（请求路径错误路由与冷却决策），
由 `combo.js` 在失败分支同步调用；宿主通过 `optimizeCandidates` 返回的 `ruleEngine` 运行时注入规则快照、
冷却覆盖与结果回调，引擎层不反向依赖 `src/`。

判定命令（等价于脚本 `npm run check:open-sse`）：

```bash
git diff --name-only origin/main...HEAD -- open-sse
```

唯一豁免：`open-sse/AGENTS.md` 自身（它是约束文档，不是引擎代码，必须随约束一起演进）。
除它以外，`open-sse/` 下任何文件出现在上面命令的输出里都算越界。

### Trae 工作区上下文例外（2026-12-17 起）

`traeQuery.js`、`traeToolProtocol.js`、`traeConfig.js` 是白名单的**定向例外**，不是
“顺手改引擎”。原因：

- 长对话时 `traeQuery.js` 把 `assistant.tool_calls` + `role:"tool"` 结果放到预算最后，
  装不下就静默丢弃，模型因此看不到上一轮 `read_file` 的内容，表现为“读不到项目文件”；
- `traeToolProtocol.js` 对工具 schema 做总预算压缩，工具多时会把 `read_file` 的
  `required:["path"]` 等必填/路径参数截掉，工具即使下发也不可用；
- `traeConfig.js` 是 `open-sse/config` 的唯一常量来源，上述预算/保护标记必须和引擎配置
  放在一起，`src/` 不能反向被引擎依赖。

为什么不能只在 `src/sse` 包装：`src` 只拿到最终 HTTP body，工具历史顺序、工具 schema 压缩
和 system 段落裁剪都发生在 query 组装/工具协议层，宿主无法在不复制引擎逻辑的前提下修正。

验证证据（用户实测）：

- 两次请求日志均出现 `[Trae] query trim reasons: ... tool_history_truncated ...`，
  时间戳 `08:28:59`、`08:29:34`，请求均 HTTP 200 正常；
- 说明截断不再静默，且工具历史被明确记录，而不是悄悄丢掉。

这三个文件仍只做必要改动，不做格式化/重排；相关回归测试见
`tests/unit/trae-workspace-context.test.js`。

白名单**之外**的任何改动（新增、删除、重命名、整目录搬迁都算）必须先满足以下三条，缺一不可：

1. 先出**书面方案**：写清改哪个文件、改什么、为什么；
2. 说明**为什么不能在 `src/sse` 宿主层做**（能力、时序、还是纯工程便利——纯便利不算理由）；
3. 经**用户确认**后才可提交。

禁止事项（无例外）：

- 禁止用「整文件取旧版」的方式解决冲突（`git checkout --theirs` / 手工粘贴旧版全量文件）；
- 禁止提交「还原代码」「恢复上游实现」这类批量回滚 commit（会静默抹掉引擎侧修复）；
- 禁止 `git merge` / `git cherry-pick` 上游或其它分支的 `open-sse/` 提交。

白名单内文件同样只做**必要改动**：不要顺手格式化、重排 import、改注释文案。

## 2. 提交前检查清单

按顺序执行，任一步失败就不要提交：

1. `npm run check:open-sse` —— `open-sse/` 边界检查（白名单外差异会非 0 退出；除已提交差异外，
   还覆盖工作区与未跟踪文件，所以提交前跑才有意义）；
2. `npx eslint .` —— lint（配置 `eslint.config.mjs`）；
3. 定向测试：`cd tests && npx vitest run unit/<相关>.test.js`；
4. 需要判定回归时用闸门，而不是「全绿」：
   `node tests/__baseline__/verify-no-regression.mjs <results.json>`；
5. 改了 provider registry / alias / OAuth URL 时，额外跑 `tests/__baseline__/verify-*.mjs` 与
   `node scripts/audit-capabilities.mjs --check`。

## 3. 跑完门禁就地清理，不留垃圾

门禁/测试/打包产物一律 `rmSync(force:true)` 物理删除，**不要**走回收站
（`Remove-Item` 带 `RecycleOption`、资源管理器删除、`shell.Recycle` 都会进 `$Recycle.Bin`，
本机 D 盘回收站已积到 21GB）：

1. 每次门禁收尾跑 `npm run sweep:tmp`（清 `%TEMP%` 下 `10router-*` / `optimizer-*`
   超过 6 小时的残留，这些是测试 `mkdtempSync` 没删掉的目录）；
2. 收工或大改后跑 `npm run sweep:all`（额外清 `.next`、`.next-cli-build`、`desktop/dist*` 等
   工作区构建产物，约 3.8GB，可再生）；
3. 新增测试用 `mkdtempSync` 建目录时必须在 `afterEach`/`afterAll` 里 `rmSync(force:true)`，
   别只依赖临时目录被系统回收。

## 4. 其它既有边界（长期有效，不因本次新增而放宽）

- 纯 JavaScript ESM，无 TypeScript；`@/*` → `src/*`。
- `open-sse/config/` 是唯一常量来源，禁止在别处硬编码模型名、超时、上限。
- `open-sse/providers/registry/index.js` 是**脚本生成**的静态 import 列表，禁止手改，
  用 `scripts/migrate-registry.mjs` / `scripts/injectDisplayToRegistry.mjs` 重新生成。
- 安全相关（`JWT_SECRET`、`INITIAL_PASSWORD`、`custom-server.js` 的 IP / 转发头处理）改动要格外谨慎，
  保留「只信任 loopback 反代转发头」的既有逻辑。
- 测试套件**不是**全绿基线（约 36 个预期红），回归判定只看 `verify-no-regression.mjs`。

---

## 5. 需求 → 计划 → 测试记录闭环（强制）

> 通用原文见 dev-board `docs/项目硬约束.md` 第四节。违反视为未完成。

1. **需求先行**：新增开发计划前，先在 `docs/需求台账.md`（或 dev-board「需求」页）登记需求；创建计划必须关联至少 1 条需求编号。dev-board 会拒绝未关联需求的新计划。
2. **计划承接**：计划创建/调整后，需求台账「关联 bug/计划」列必须出现该计划编号（走 dev-board 时自动写回；手工建计划要补）。
3. **测试用例**：计划 `config.test_cases` 至少 1 条；没有用例的计划不得标记完成。
4. **测试记录**：每次完成计划、里程碑或门禁，必须通过 dev-board 跑测试脚本（如 `cd tests && npx vitest run unit/<相关>.test.js`）或记录计划级人工验证，落 `test_run`（`plan_id` 指向该计划）。计划 `status=done` 前必须有至少 1 条 `status=passed` 的记录。**AI 跑 vitest 后用 `tools/run-tests-and-record.py` 自动记录（见 §6），无需手动录入。**
5. **如实记录**：被跳过 / 排队 / 等待的检查写清原因，不得写成通过；不得手工改 `test_run.status` 或直接改 `.dev-board` 库伪造记录。
6. **缺口查询**：`GET /api/requirements?gap=no_plan|no_test_case|no_test_record|no_pass|no_acceptance`、`GET /api/plans?gap=no_requirement|no_test_case|no_test_record|no_pass`。需求实现状态由关联计划状态 + 测试记录派生，`impl_status` 仅作人工口径备注。

---

## 6. 测试结果自动记录 + MCP 未启动降级（强制）

### 6.1 自动记录链路

AI 跑 vitest 时用 `tools/run-tests-and-record.py` 代替直接 `npx vitest run`，包装器跑完 vitest 后**自动**调用 `E:\游戏\dev-board\tools\record_test_run.py` 记录到 dev-board：

```bash
# 代替直接 npx vitest run
python tools/run-tests-and-record.py --plan plan_xxx
python tools/run-tests-and-record.py --plan plan_xxx -- unit/capabilities.test.js
```

- 传入 `--plan` 时记录关联到该计划；
- 不传 `--plan` 时记录为总体测试结果；
- 记录失败只打印警告，**不影响 vitest 退出码**。

### 6.2 双通道写入（REST API 优先，SQLite 兜底）

`record_test_run.py` 按以下顺序写入：

1. **dev-board 服务运行中**（`127.0.0.1:5180` 可达）→ 调 REST API，走字段级校验与幂等；
2. **dev-board 服务未运行** → 直接写项目 `.dev-board/dev-board.db` 的 `test_run` 表（Python `sqlite3` 标准库）。

### 6.3 MCP 未启动时 AI 直接维护数据

dev-board MCP 服务未启动时，AI **仍可完整维护**计划 / Bug / 需求 / 测试记录数据：

| 操作 | MCP 运行中 | MCP 未启动 |
|---|---|---|
| 读数据 | MCP `get_plan` / `get_bug` 等 | Python `sqlite3` 直查 `.dev-board/dev-board.db` |
| 写计划 / Bug | MCP `create_plan` / `create_bug` | Python `sqlite3` 直写 |
| 写需求台账 | MCP `create_requirement` | Python `sqlite3` 直写 + 手工同步 `docs/需求台账.md` |
| 记录测试结果 | MCP `record_plan_verification` | `record_test_run.py` 自动降级 SQLite |
| 资料库三表（doc/acceptance/requirement） | MCP 写入（自动回写源 `.md`） | **必须启动 dev-board 服务**，源 Markdown 是本体 |

> **资料库三表例外**：doc / acceptance / requirement 的源 `.md` 是本体、SQLite 是派生索引，增改必须经 dev-board REST/MCP 回写源文件。MCP 未启动时只能只读查询。

### 6.4 AI 跑测试后的标准动作

```
1. 跑测试：python tools/run-tests-and-record.py --plan <计划ID> [测试文件...]
2. 包装器自动记录到 dev-board                （无需手动操作）
3. 如自动记录失败（服务未运行），AI 可手动补录：
   python E:\游戏\dev-board\tools\record_test_run.py \
     --project-id proj_10router \
     --project-path "D:\Code\me\10router" \
     --plan-id <计划ID> --result passed|failed \
     --report reports/vitest-results.json \
     --source vitest --kind script --note "备注"
```

AI 不得跳过记录步骤；自动记录失败时必须手动补录。
