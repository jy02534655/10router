// 人工维护的业务用例汇总。新增模块用例时在这里登记。
import keys from "./keys.case.js";
import providers from "./providers.case.js";
import combos from "./combos.case.js";
import optimizer from "./optimizer.case.js";
import modelTools from "./model-tools.case.js";
import usage from "./usage.case.js";
import quota from "./quota.case.js";
import cliTools from "./cli-tools.case.js";
import proxyPools from "./proxy-pools.case.js";
import translator from "./translator.case.js";
import consoleLog from "./console-log.case.js";
import settings from "./settings.case.js";
import catalog from "./catalog.case.js";
import system from "./system.case.js";
import sessionPool from "./session-pool.case.js";
import interactions from "./interactions.case.js";

export const CASES = {
  "endpoint-keys": keys,
  providers,
  combos,
  optimizer,
  "model-tools": modelTools,
  usage,
  quota,
  "cli-tools": cliTools,
  "proxy-pools": proxyPools,
  translator,
  "console-log": consoleLog,
  settings,
  catalog,
  system,
  "session-pool": sessionPool,
};

// 跨模块交互用例：单独成组，最后执行。
export const INTERACTION_CASES = interactions;
