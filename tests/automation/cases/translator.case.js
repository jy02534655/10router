// 翻译器模块业务用例：只测输入校验与只读路径，避免把测试文件写进仓库 logs/。
const cases = [
  {
    id: "translator.load-validation",
    name: "GET /api/translator/load 缺少/非法文件名返回 400",
    run: async (t, expect) => {
      const missing = await t.get("/api/translator/load");
      expect(missing.status).toBe(400);

      const invalid = await t.get("/api/translator/load?file=../../etc/passwd");
      expect(invalid.status).toBe(400);
    },
  },
  {
    id: "translator.save-validation",
    name: "POST /api/translator/save 缺少内容/非法文件名返回 400",
    run: async (t, expect) => {
      const missingContent = await t.post("/api/translator/save", { file: "1_req_client.json" });
      expect(missingContent.status).toBe(400);

      const invalidFile = await t.post("/api/translator/save", { file: "evil.json", content: "{}" });
      expect(invalidFile.status).toBe(400);
    },
  },
];

export default cases;
