// 云端备份模块共享常量（服务端 provider 与 dashboard 页面共用，不依赖 node 内置模块）。
// 云端表结构与 dev-board 云端同步保持一致：sync_blob(project_id, payload, updated_at)。
// 10router 只有一个库，固定用 BACKUP_KEY 作清单键，分片键为 `<key>::<gen>::c<i>`。
export const BACKUP_KEY = "10router";
// 分片大小（UTF-8 字节）：Cloudflare D1 / Supabase 单请求有体积限制，64KB 留足余量。
export const CHUNK_BYTES = 64 * 1024;
export const CHUNK_SEP = "::";
// Supabase 没有执行任意 SQL 的接口，需用户在 SQL Editor 手动建表（界面可复制）。
export const SUPABASE_TABLE_SQL = [
  "CREATE TABLE IF NOT EXISTS sync_blob (",
  "  project_id TEXT PRIMARY KEY,",
  "  payload TEXT NOT NULL,",
  "  updated_at TEXT NOT NULL",
  ");",
].join("\n");
