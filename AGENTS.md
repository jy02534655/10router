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

---

<!-- dev-board:constraints:start -->
## 通用硬约束（dev-board 自动写入，请勿手改本块）

> 版本：63c73d5a0e58 ｜ 来源：dev-board `docs/项目硬约束.md`。
> 本块由 dev-board 维护；修改规则请改 dev-board 源文件后执行约束同步，不要直接编辑块内内容。

## 一、门禁互斥：先查是否已有门禁在跑，有就等待或跳过

**门禁**指一切会长时间占用 CPU / Godot / 端口 / 日志目录的检查：`check_all.cmd`、`check_static.cmd`、GUT、E2E、UI 截图基线、soak，以及 dev-board 里注册的测试脚本。

跑门禁前必须做：

1. **通过 dev-board 触发**（MCP `run_script` / `POST /api/test-runs/run/:scriptId`）：服务端已内置互斥，不要绕过。
   - 同一脚本已在运行或排队 → 返回 `status=skipped`，本次不再起进程；
   - 同项目有别的脚本在运行 → 返回 `status=queued`，进入该项目 FIFO 队列，前一个结束后自动开始；
   - 拿到 `skipped` / `queued` 就照实记录，**不要绕过 dev-board 再手动起一份**。
2. **直接跑命令**（在项目目录里）：先查证据，再决定等待还是跳过。
   - `我的传奇`：`reports/latest/.gate.lock` 是否存在（存在即另一个门禁在跑；超过 6 小时视为残留，可接管）；
   - dev-board：`GET /api/test-runs?status=running`，或 `tasklist /FI "IMAGENAME eq Godot*"`。
   - 有门禁在跑 → **等待**（轮询上述证据，直到锁/记录消失）或**本次跳过**（在计划 `checklists.md` / 测试记录里写明“因另一门禁在跑而跳过”）。
3. **禁止**：并发跑两个门禁；门禁运行期间重启服务、清理日志或产物目录；改脚本名 / 换端口绕过去重；kill 别人的门禁进程（确认是超龄残留才可接管）。

## 二、调试排队：多会话禁止同时启动程序

同一时间、同一项目只允许一个会话启动“程序类”操作：Godot 编辑器 / 游戏实例、`npm start` / `npm run dev`、构建 / 导出、soak / E2E、UI 截图基线、需要独占端口的工具。

1. **启动前先查**：端口（dev-board 后端 `5180`、前端 `5175`）、进程（Godot、node）、`.dev-board` 里 `status=running` 的记录。
2. **已在运行就复用**：不要重启，也不要另起一个实例；确需重启时先说明，并只停自己启动的那个进程。
3. **被别的会话占用就排队**：等它结束（轮询端口 / 进程 / 记录）或跳过，把“已排队 / 已跳过”写进本次记录。
4. **需要独占时加锁**：`.dev-board/locks/<用途>.lock`（内容：会话标识、PID、开始时间），用完立即删除；锁超过 6 小时视为残留可接管。

**禁止**：多会话同时跑 Godot / soak / E2E；同时起两个 dev server；无提示 kill 别人的进程；把“没排上队”写成“跑过”。

## 三、检查清单（跑门禁 / 启动程序前逐条过）

- [ ] 这门禁 / 程序是不是已经有人在跑？（锁文件、running 记录、进程、端口）
- [ ] 在跑的是我自己刚起的，还是别人的？（别人的 → 排队或跳过）
- [ ] 我要用的端口 / 引擎实例是否已被占用？
- [ ] 结果里是否写清了“排队 / 跳过 / 等待了多久”？

## 四、需求 → 计划 → 测试记录闭环（强制）

**没有需求不建计划；没有测试用例与通过的测试记录，计划不得标记完成。**

1. **需求先行**：新增开发计划前，必须先在需求台账登记需求（项目 `docs/需求台账.md`，或 dev-board「需求」页录入）。**任何功能改动都算需求**——包括 UI 修复、按钮/loading 体验优化、错误提示改进、菜单调整、枚举值补全，一律先录需求再写代码，**没有例外，不存在「改动太小可以不录」的情况**。创建计划时必须关联至少 1 条需求编号；dev-board 会拒绝未关联需求的新计划。
2. **计划承接**：计划创建后，需求台账的「关联 bug/计划」列必须出现该计划编号。通过 dev-board 创建计划时服务端自动写回；手工建计划必须自行补链。
3. **测试用例**：计划 `config.test_cases` 至少 1 条，且**创建计划时就必须同时登记**（dev-board 会拒绝缺测试用例的新计划，与「必须关联需求」同级门槛）；不得先建空计划后补。没有测试用例的计划不得标记 `done`。
4. **测试脚本入库**：新写的测试脚本必须登记进 dev-board 测试脚本注册表（`POST /api/scripts` / MCP `register_script`，落项目库 `script` 表），写清名称、类型、执行命令、功能说明（测什么、前置依赖、产物位置、注意事项）、参数、超时、门控与标签；并通过脚本关联接口（`POST /api/links` / MCP `link_script`）关联到对应计划或 Bug（`source_type=plan|bug`）。只把脚本文件写进仓库、未在 dev-board 注册并关联的，视为脚本未入库、闭环未完成；计划标记 `done` 前其测试脚本必须已入库且能经 dev-board 触发执行（`run_script`）。脚本文件与注册信息随改动一并提交入库。
5. **测试记录**：每次完成计划、里程碑或门禁，必须通过 dev-board 跑测试脚本，或记录计划级人工验证，落一条 `test_run`（`plan_id` 指向该计划）。计划标记 `done` 前必须有至少 1 条 `status=passed` 的记录。
6. **如实记录**：被跳过 / 排队 / 等待的检查必须写清原因，不得写成通过；不得手工修改 `test_run.status`，也不得直接改 `.dev-board` 库伪造记录。
7. **闭环查询**：`GET /api/requirements?gap=no_plan|no_test_case|no_test_record|no_pass|no_acceptance|done_without_pass`、`GET /api/plans?gap=no_requirement|no_test_case|no_test_record|no_pass|last_run_failed`。需求实现状态由关联计划状态 + 测试记录派生，`impl_status` 只作人工口径备注；**最近一次测试失败即判「测试未通过」**（历史通过不算），人工归档的需求固定为「已归档」。
8. **一致性**：删除计划必须同时清理需求台账里对该计划的引用（dev-board 已自动处理）；资料同步重建派生表时必须保留 `archived / verified_at / ai_opinion` 三列，否则归档与核验状态会被冲掉。

## 五、问题 / 评审 / 修复必须录入 Bug 台账（强制）

**任何评审、安全评估、用户反馈、验收或回归发现的问题，只要形成可验证的问题项，就必须在项目 dev-board 的 Bug 台账里有记录。**

1. **录入时机**：发现问题时先建 Bug（`open`）；修复并验证通过后更新为 `fixed`。不允许只改代码、只在报告里写结论而不建 Bug。
2. **必填信息**：`title`、`type`、`severity`、`status`、`description`（现象 / 根因 / 影响）；`source` 写明来源（报告路径 + 章节、commit 哈希或会话任务）；已修复项在 `fix_info` 写清修复日期、涉及文件、验证命令与真实结果。
3. **完成定义**：没有对应 Bug 记录（或状态 / 修复证据未更新）的评审修复不得宣称完成；交付说明必须列出关联 Bug 编号。
4. **如实记录**：未修复的保持 `open`；未运行或被跳过的验证按本文件第三节要求写明，不得把未验证写成 `fixed`。
5. **AI 会话**：开工前查看相关 Bug 台账；收工前通过 dev-board REST / MCP（`create_bug` / `update_bug`）补录或更新，不要直接改库。
6. **Bug 与需求的关系**：用户反馈的问题**先走 Bug 流程**（先建 Bug 再改代码）；如果修复涉及功能改动（新增枚举值、新接口、新 UI 入口等），再补录需求并建计划。Bug 先行，需求随后——两者不互相替代。

## 六、约束规则变更同步（强制）

1. **唯一权威**：通用约束以 dev-board `docs/项目硬约束.md` 为准；各项目 `AGENTS.md` 中的托管块由 dev-board 维护，使用带版本号的 dev-board constraints 起止注释标记包裹，块内不要手改。
2. **变更后必须评估并同步**：本文件或 dev-board 通用约束更新后，必须评估哪些已登记项目受影响；对适用的已关联项目执行约束同步（REST `POST /api/projects/sync-constraints`、MCP `sync_project_constraints` 或 managers 的同步入口），把新版本托管块写回各项目 `AGENTS.md`。
3. **保留自定义内容**：同步只替换托管块，不覆盖块外内容；各项目可保留自己的项目特有规则，但不得与通用硬约束冲突。项目自定义约束写在独立托管块（dev-board custom-constraints 起止注释标记，由「约束管理」页维护）内，通用约束同步永远不替换、不删除该块。
4. **同步后核验**：确认各项目 `AGENTS.md` 托管块版本号一致；未同步或暂不适用的项目要在交付说明里写明原因。

## 七、需求变更必须留痕并联动（强制）

**需求内容或验收口径发生变更时：先留痕，再联动计划测试用例与验收口径，最后重跑测试。**

1. **留痕**：需求台账条目的标题 / 状态 / 依据 / 实现备注 / 验收编号 / 关联等字段变更、验收清单条目的必须项 / 禁止项 / 验收方式变更，以及归档 / 取消归档 / 人工核验 / AI 意见落库等运维动作，都必须留下字段级变更记录（old→new、时间、动作），写项目库 `change_log` 表；派生表（requirement/acceptance）会被同步重建，变更历史不得只存在派生表里。查询走 REST `GET /api/requirements/:key/changes`、`GET /api/acceptance/:key/changes`、MCP `get_change_log`、需求详情页「变更记录」区块。
2. **联动**：需求内容变更后，其关联计划的 `config.test_cases` 与验收口径（`acceptance` / 验收清单条目）必须同步核对更新——行为变了测试用例必须跟着改，否则旧测试通过不代表新行为正确；只改需求不改计划测试用例的，视为闭环未完成。
3. **重测**：需求或验收口径变更后，旧测试记录保留作历史但不代表新行为，必须重跑测试产生新记录；派生状态自动反映（计划退回进行中或最新测试失败时，需求自动变「进行中 / 测试未通过」），不得手工改派生状态掩盖。
4. **如实留痕**：留痕由服务端写入点自动记录，不得手工补造或删除变更历史；无变更时不产生空记录。

---

## 八、代码提交：完成计划 / 修复 Bug 后直接提交（强制）

**完成即提交：没有特殊情况，无需再向用户请示，直接提交代码。**

1. **触发时机**：完成一个计划（`status=done` 且测试门槛通过）或修复并验证通过一个 Bug 后，本次改动即为一个可提交单元，应立即提交，不要攒到最后一次性提交。
2. **默认直接提交**：没有特殊情况时**无需逐次询问**，直接在对应仓库执行 `git add` + `git commit`；commit message 写明关联的计划 / Bug 编号（如 `plan-12`、`bug-34`）与改动摘要，保持台账与提交历史可追溯。
3. **特殊情况（先说明原因，按用户意见处理）**：
   - 必需的验证被跳过 / 排队且未获认可，或测试未通过——先不提交；
   - 改动超出本次任务范围，或工作区混有他人 / 其它任务的未提交改动，无法干净拆分；
   - 涉及密钥、敏感信息、大文件等不确定是否应入库的内容；
   - 目标目录不是 git 仓库、没有写权限，或用户明确要求暂缓 / 自行提交。
4. **记录**：提交后把 commit 哈希写入交付说明；有对应 Bug 的，在 `fix_info` 补记 commit 哈希。未能提交的写明原因，不得静默跳过。
5. **禁止**：跳过验证直接提交；把未验证改动写成已提交；未经授权 push 远端或提交到他人分支。

---

## 九、开工前强制检查（改代码前必过）

**任何代码改动动手前，必须先过以下检查；未过不得改代码。** 本节是第四节（需求闭环）和第五节（Bug 台账）的入口 gate，不是重复——是强制拦截点。

1. **用户反馈 / 评审 / 验收发现的问题**：先建 Bug（`open`），再改代码。Bug 修复验证后更新为 `fixed`。
2. **任何功能改动（含 UI 微调、按钮样式、间距调整、错误提示改进、枚举值补全）**：先录需求，再写代码。**没有「改动太小可以不录」的例外。**
3. **Bug 与需求的关系**：用户反馈的问题先走 Bug 流程；如果修复涉及功能改动（新增枚举值、新接口、新 UI 入口等），再补录需求并建计划。Bug 先行，需求随后——两者不互相替代。
4. **闭环顺序**：录需求 → 建计划（含测试用例）→ 开发 → 执行测试 → 更新状态（计划 `done` + 测试记录 `passed`）。每一步都有 dev-board 接口留痕，不得跳过。
5. **自检**：改代码前问自己——"这个改动录 Bug 了吗？录需求了吗？" 两个都没录 → 先录再改。
6. **需求查重/合并**：录新需求前必须查现有需求台账，确认不是重复或同系列演进。同一功能的多个子需求（如云端同步的 Provider 支持、UI 修复等）应合并为一条需求，不得散录多条。同系列需求先合并再建计划，不得各自独立建需求。违反此条导致需求碎片化的，视为约束缺失。

---

## 十、产物与临时文件落盘位置（强制）

**会话过程中产生的文件，以及开发程序产生的文件，必须按类型归口到固定目录，不得散落在项目根目录。**

1. **适用范围**：AI 会话过程中产生的文件（截图、临时脚本、中间产物、草稿、调试输出等）与开发程序运行产生的文件（日志、备份、测试脚本、构建产物等），都适用本节。
2. **四类归口（根目录 = 项目根目录）**：
   - **日志 → `log/`**：脚本执行、门禁、测试、服务运行、构建等日志一律写入 `log/`；禁止把 `.log` 文件直接写到项目根目录。
   - **备份 → `backup/`**：代码备份、配置备份、数据导出、数据库快照等备份文件一律写入 `backup/`；禁止散落根目录。
   - **测试脚本 → `tests/`**：会话或开发过程中新写的测试脚本、验证脚本、临时用例写入 `tests/`（项目已有正式测试目录如 `tests/longterm/` 的，正式脚本仍按项目结构；会话临时脚本集中存放），并与 dev-board 测试脚本注册表登记关联。
   - **其他临时产物 → `temp/`**：无法归入上述三类的临时文件（一次性脚本、中间产物、临时数据、草稿、调试截图等）一律写入 `temp/`。
3. **兜底原则**：不确定归哪一类的，一律放 `temp/`，不得放根目录。
4. **不入库**：`temp/`、`log/`、`backup/` 目录内容默认不入库（随 `.gitignore` 忽略）；`tests/` 中的正式测试脚本按第四节要求随改动提交入库。
5. **产物归位**：构建产物、截图、报告等固定产物按项目约定目录存放（`reports/`、`docs/imges/` 等），不落在根目录。

---

## 十一、数据治理（分类统一、需求去重、用例组迁移、文档清理）

> 详细规范见 `docs/数据治理规范.md`，本节为强制摘要。

1. **分类字典**：计划分类 ≤ 13 个、Bug 分类 ≤ 15 个、文档分类 ≤ 2 个，按 `docs/数据治理规范.md` 第一节字典归并，不允许自创新分类名。
2. **需求去重**：同一功能只保留一个权威入口（R 系列 → F 系列），旧需求标记「重复·已合并」并更新计划引用。
3. **用例组**：done/archived 计划可标记豁免；在建/规划计划必须关联用例组（`config.test_cases` 非空）。
4. **文档清理**：`plan.config.docs` 死引用（源文件已删除）必须清理；验收表保留不删（闭环数据基础）。
5. **治理流程**：录需求 → 建计划 → 执行治理（步骤1→6）→ 同步权威源 → 验证（npm test + pnpm build）→ 录测试记录 → 计划置done。

---
<!-- dev-board:constraints:end -->
