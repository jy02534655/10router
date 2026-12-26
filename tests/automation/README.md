# 自动化回归测试（tests/automation）

长期运行的模块回归套件：**布局一致性审计 + 各模块功能用例 + 跨模块交互 + 按提交记录自动更新用例**。
除「云端同步」外，所有模块都有用例；每次运行结束会删除测试数据并断言零残留。

## 快速开始

```bash
# 全量：同步用例 → 跑全部模块与布局审计 → 写报告
npm run test:auto

# 只跑某个模块（仍会跑布局审计；id 可写全名或后缀，如 keys / providers）
npm run test:auto -- --module keys

# 不根据提交记录更新用例（用上一次生成的 specs.generated.json）
npm run test:auto -- --no-sync

# 确认新增布局差异可接受后，更新布局基线（日常不要跑）
npm run test:auto:baseline
```

退出码与 vitest 一致：`0` 全绿，`1` 有失败。报告写入 `tests/automation/report/`（已 gitignore）：

- `latest.md`：分组通过率、失败详情、用例自动更新摘要、提示；
- `latest.json`：机器可读结果；
- `history.jsonl`：每次运行一行，便于看趋势。

## 目录结构

```
tests/automation/
├── registry.mjs               # 模块注册表：API/页面目录、路由白名单、冒烟接口、隐藏页、排除模块
├── case-sync.mjs              # 依据 git 提交 + 工作区改动重新生成用例清单
├── harness.mjs                # 直接调用路由处理器 + 前缀清理
├── cases/                     # 人工业务用例（按需求随时改）
│   ├── keys.case.js           # 端点与密钥
│   ├── providers.case.js      # 供应商 / 自定义节点 / 连接
│   ├── combos.case.js         # 组合
│   ├── optimizer.case.js      # 智能路由
│   ├── model-tools.case.js    # 模型工具
│   ├── usage.case.js          # 用量统计
│   ├── quota.case.js          # 配额推送
│   ├── cli-tools.case.js      # CLI 工具状态
│   ├── proxy-pools.case.js    # 代理池
│   ├── translator.case.js     # 翻译器校验
│   ├── console-log.case.js    # 控制台日志
│   ├── settings.case.js       # 设置与安全
│   ├── catalog.case.js        # 公告 / 标签 / 价格
│   ├── system.case.js         # 健康检查 / 版本 / 模型清单 / 初始化
│   ├── session-pool.case.js   # 会话池（Cookie 站点槽位）
│   └── interactions.case.js   # 跨模块交互
├── layout-checks.mjs          # 导航/页面/共享组件/设计 token 静态审计
├── layout-baseline.json       # 历史遗留基线（只许减少）
├── layout.spec.test.js
├── modules.spec.test.js
├── specs.generated.json       # 自动生成（提交入库，便于 review 用例变化）
├── routes.generated.js        # 自动生成的路由 import 表
├── state.json                 # 上次成功运行的 commit（用例增量基准）
└── run.mjs                    # 入口：同步 → vitest → 报告 → 更新 state
```

## 三层用例

| 层 | 来源 | 内容 | 维护方式 |
|---|---|---|---|
| 业务用例 | `cases/*.case.js` | CRUD、校验、脱敏、限额、配置回滚、鉴权 | 按需求直接改文件 |
| 自动用例 | `specs.generated.json` | 每个登记模块的路由契约、页面入口存在性、只读冒烟 | 每次运行由 `case-sync` 重新生成 |
| 布局审计 | `layout.spec.test.js` | 导航↔页面、统一内容容器、禁止自绘侧边栏、语法、设计 token、i18n | 基线只减不增 |

自动用例的“契约”用例在**运行时重新扫描目录**，所以新增 `route.js` 会立刻纳入检查；删除/重命名路由会让相关业务用例失败并提示更新。

## 用例如何随提交记录更新

每次 `npm run test:auto` 先执行 `case-sync.mjs`：

1. 读取 `state.json` 里上次**成功**运行的 commit；
2. 收集 `上次..HEAD` 的提交文件清单 + 当前工作区改动；
3. 用 `registry.moduleForPath()` 把文件映射到模块；
4. 重新扫描每个模块的 `apiDirs/pageDirs`，生成契约/冒烟/页面用例；
5. 未登记的新 API/页面目录会自动挂一条“发现”用例，并在报告里提示补业务用例；
6. 模块源码变了、但对应 `cases/*.case.js` 没变时，报告提示“用例可能过期”；
7. `src/` 下出现无法映射到任何模块的文件会直接判失败（覆盖缺口）。

失败时**不推进** `state.json` 的 commit，下次仍从同一段范围同步，避免“失败一次就漏掉变更”。

## 数据隔离与清理

- 默认把 `DATA_DIR` 指向系统临时目录（`10router-autotest-*`），整个运行不碰用户真实数据库；
- 所有测试数据带 `__auto_<runTag>_` 前缀，运行结束按前缀扫描删除 `apiKeys / combos / providerConnections / providerNodes / proxyPools / usageHistory / _meta`；
- 最后一个用例会先故意留下一条前缀数据，再执行清理，断言 `removed.apiKeys >= 1` 且残留为 0；
- 临时目录在 `afterAll` 整目录删除；
- 如需指向已有目录，必须同时设置 `AUTO_TEST_DATA_DIR` 与 `AUTO_TEST_ALLOW_SHARED=1`，否则 spec 直接拒绝运行。

## 新增模块 / 用例

1. 在 `registry.mjs` 的 `MODULES` 增加一项：`apiDirs`、`pageDirs`、`navHrefs`、`routes`（需要 import 的路由白名单）、`smoke`（安全只读 GET）、`cases`（用例文件名）；
2. 在 `cases/` 新建 `<name>.case.js`，导出 `[{ id, name, run(t, expect) }]`，并在 `cases/index.mjs` 登记；
3. 运行 `npm run test:auto -- --module <id>` 验证；
4. 如果页面/导航有新增，先跑 `npm run test:auto:baseline` 前确认差异是预期内的，否则布局审计会拦下。

`t`（harness）提供：`get/post/put/patch/del`、`db`、`adapter`、`name()`、`nodePrefix()`、`track()`、`runTag`。

## 布局一致性口径

硬约束（直接失败）：

- 导航 `href` 必须指向存在的 `page.js`；导航不重复；
- 每个 `dashboard/*` 页面目录必须在导航中，或列入 `HIDDEN_PAGES`；
- 页面必须在 `DashboardLayout` 内，内容统一走 `max-w-7xl` 容器；
- 页面不得自行引入 `Sidebar` / `Header`；每个 `page.js` 必须有 default export；
- 侧边栏高亮必须按 `pathname.startsWith(href)` 判断（子页面不丢高亮）；
- 所有 dashboard JS 必须能被 esbuild 解析（防漏括号导致整页白屏）。

基线约束（只拦新增）：硬编码色值、未翻译导航词条、未使用共享 UI 组件的页面。修好后报告会提示可以下调基线。

## 排除范围

- **云端同步（cloud-sync）**：外部托管服务，本地没有可写同步端点，按需求整模块排除；其路径变更不会触发用例，也不计入覆盖缺口。
- 依赖真实上游的接口（供应商测试、OAuth、语音试听等）只做契约/页面检查，不发外部请求。
- 中间件鉴权不参与（直接调用路由处理器），因此用例覆盖的是路由自身行为，不是网关策略。
- 默认临时 `DATA_DIR` 下 `usageDaily` 聚合随目录一起丢弃；若显式使用 `AUTO_TEST_DATA_DIR` 指向真实数据目录，只回收 `usageHistory` 明细，日聚合需人工核对（不建议这么用）。

## dev-board 登记（项目约束闭环）

本项目要求「需求 → 计划 → 测试记录」，本套件已在 dev-board 登记：

| 项 | 编号 |
|---|---|
| 需求 | `REQ-QA-001` |
| 计划 | `plan_my3l86p8k911mw`（done，5 条测试用例） |
| 脚本 | `script_my3l8mz3l5nrfj`（`node tests/automation/run.mjs`，type=e2e，timeout=600） |
| 计划↔脚本 | `link_my3lbaq4f0ifr3`（regression） |
| 最近记录 | `run_my3l9589nenwrw`（passed，exit 0，139 条用例） |

通过 dev-board 触发（服务端内置门禁互斥，不要绕过）：

```bash
curl -X POST http://127.0.0.1:5180/api/test-runs/run/script_my3l8mz3l5nrfj   -H "Content-Type: application/json"   -d '{"plan_id":"plan_my3l86p8k911mw"}'
```

新增模块或调整用例后，若脚本命令/超时不变，无需重新登记；改命令或新增脚本时走 `POST /api/scripts` 并补 `test_run`。

## CI 接入示例

```yaml
- name: 自动化回归
  run: npm run test:auto
- name: 上传报告
  if: always()
  uses: actions/upload-artifact@v4
  with:
    name: auto-test-report
    path: tests/automation/report/
```

仓库门禁要求记录测试结果时，可先跑本套件，再用 `python tools/run-tests-and-record.py` 记录对应计划的 vitest 结果；本套件本身会写 `report/latest.json` 作为证据。
