# -*- coding: utf-8 -*-
"""run-tests-and-record.py — 10router 测试包装器：跑 vitest + 自动记录到 dev-board。

用法：
  python tools/run-tests-and-record.py --plan plan_xxx
  python tools/run-tests-and-record.py --plan plan_xxx -- unit/capabilities.test.js

不传 --plan 时仍会记录（无 plan_id 的总体测试记录）。
不传测试文件时跑全量 vitest；传文件时只跑指定文件。

退出码 = vitest 退出码（0=通过，1=失败），记录失败不影响退出码。
"""

import argparse
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
RECORD_SCRIPT = r"E:\游戏\dev-board\tools\record_test_run.py"
PROJECT_ID = "proj_10router"


def main():
    parser = argparse.ArgumentParser(description="10router vitest + 自动记录到 dev-board")
    parser.add_argument("--plan", default="", help="关联计划编号")
    parser.add_argument("--project-id", default=PROJECT_ID, help="dev-board 项目 ID")
    parser.add_argument("--note", default="", help="记录备注")
    parser.add_argument("vitest_args", nargs="*", help="vitest 参数（如 unit/xxx.test.js）")
    args = parser.parse_args()

    # 1. 跑 vitest（JSON reporter）
    output_file = os.path.join(ROOT, "reports", "vitest-results.json")
    os.makedirs(os.path.dirname(output_file), exist_ok=True)

    cmd = ["npx", "vitest", "run", "--reporter=json", "--outputFile", output_file]
    if args.vitest_args:
        cmd.extend(args.vitest_args)

    print("[TEST] 运行 vitest：%s" % " ".join(cmd), flush=True)
    proc = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=600)
    vitest_exit = proc.returncode

    # 2. 确定结果
    result = "passed" if vitest_exit == 0 else "failed"
    if args.note:
        note = args.note
    else:
        note = "vitest run（退出码=%d）%s" % (
            vitest_exit,
            ("" if not args.vitest_args else " 文件=" + " ".join(args.vitest_args)),
        )

    # 3. 调用记录脚本
    record_cmd = [
        sys.executable, RECORD_SCRIPT,
        "--project-id", args.project_id,
        "--project-path", ROOT,
        "--result", result,
        "--report", output_file,
        "--source", "vitest",
        "--kind", "script",
        "--note", note,
    ]
    if args.plan:
        record_cmd.extend(["--plan-id", args.plan])

    print("[RECORD] 调用记录脚本...", flush=True)
    try:
        rec = subprocess.run(record_cmd, capture_output=True, text=True, timeout=15)
        if rec.returncode == 0:
            print("[RECORD] 测试结果已自动记录到 dev-board", flush=True)
        else:
            print("[RECORD][WARN] 自动记录失败：%s" % rec.stderr.strip(), flush=True)
    except Exception as e:
        print("[RECORD][WARN] 自动记录异常：%s" % e, flush=True)

    # 4. 输出 vitest 结果摘要
    report_data = None
    if os.path.isfile(output_file):
        try:
            with open(output_file, "r", encoding="utf-8") as f:
                report_data = json.load(f)
        except (json.JSONDecodeError, OSError):
            pass

    if report_data:
        totals = report_data.get("totals", {})
        print("\n[Vitest] tests=%d pass=%d fail=%d duration=%.1fs" % (
            totals.get("tests", 0),
            totals.get("passed", 0),
            totals.get("failed", 0),
            totals.get("duration_ms", 0) / 1000.0,
        ), flush=True)
    else:
        print("\n[Vitest] 退出码=%d（无 JSON 报告）" % vitest_exit, flush=True)

    return vitest_exit


if __name__ == "__main__":
    sys.exit(main())
