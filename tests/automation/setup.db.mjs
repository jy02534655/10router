// 隔离测试数据目录。
//
// 必须在测试文件 import 任何 src 模块之前设置 DATA_DIR：src/lib/dataDir.js 在
// 模块加载时就读取 process.env.DATA_DIR，晚一步（比如放进 beforeAll）就会落到
// 用户真实的 %APPDATA%/10router 数据库上。setupFiles 的顶层代码先于测试文件
// 执行，所以这里同步建目录、同步写 env。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

const provided = process.env.AUTO_TEST_DATA_DIR;
const dataDir = provided
  ? path.resolve(provided)
  : fs.mkdtempSync(path.join(os.tmpdir(), "10router-autotest-"));

fs.mkdirSync(dataDir, { recursive: true });
process.env.DATA_DIR = dataDir;
// 仪表盘会话/凭据加密需要稳定口令，避免测试过程中生成随机密钥带来的噪声。
process.env.INITIAL_PASSWORD = process.env.INITIAL_PASSWORD || "auto-test-only-password";
process.env.ENABLE_REQUEST_LOGS = "false";

export const AUTO_TEST_DATA_DIR = dataDir;
export const AUTO_TEST_USES_TEMP_DIR = !provided;

afterAll(() => {
  // 外部显式指定目录时保留，交给清理逻辑处理；默认临时目录整目录删除。
  if (!AUTO_TEST_USES_TEMP_DIR) return;
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // 系统临时目录回收兜底；不掩盖测试结果。
  }
});
