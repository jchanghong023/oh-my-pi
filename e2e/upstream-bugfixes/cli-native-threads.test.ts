import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { type Context, test } from "../helpers/suite";
import { windowsExecutableFixture } from "./cli-windows-exe";

export default [
	test("多个 Windows 进程并行搜索时，每个原生异步调度池最多四个线程", async (t: Context) => {
		if (os.availableParallelism() <= 4) t.block("需要超过四个可用逻辑处理器，才能区分默认池和受限池");
		const tools = await windowsExecutableFixture(
			t,
			"thread-inspector",
			`using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
class ThreadInspector {
	[DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint access, bool inherit, uint id);
	[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
	[DllImport("kernel32.dll")] static extern int GetThreadDescription(IntPtr thread, out IntPtr description);
	[DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
	static void Main(string[] args) {
		using (Process process = Process.GetProcessById(Int32.Parse(args[0]))) {
			foreach (ProcessThread thread in process.Threads) {
				IntPtr handle = OpenThread(0x0800, false, (uint)thread.Id);
				if (handle == IntPtr.Zero) continue;
				try {
					IntPtr name;
					int status = GetThreadDescription(handle, out name);
					if (status >= 0) {
						string text = Marshal.PtrToStringUni(name);
						if (!String.IsNullOrEmpty(text)) Console.WriteLine(text);
						LocalFree(name);
					} else throw new InvalidOperationException("GetThreadDescription HRESULT=" + status);
				} finally { CloseHandle(handle); }
			}
		}
	}
}
`,
		);
		await Bun.write(path.join(t.cwd, "source.txt"), "NATIVE_SEARCH_RESULT\n");
		const script = path.join(t.dir, "native-search.ts");
		const native = pathToFileURL(path.join(t.root, "packages/natives/native/index.js")).href;
		await Bun.write(
			script,
			`import { glob, grep, Shell } from ${JSON.stringify(native)};
const [files, text, jobs] = await Promise.all([
	glob({ path: process.cwd(), pattern: "*.txt" }),
	grep({ path: process.cwd(), pattern: "NATIVE_SEARCH_RESULT" }),
	new Shell().liveBackgroundJobCount(),
]);
const child = Bun.spawn([${JSON.stringify(path.join(tools, "thread-inspector.exe"))}, String(process.pid)], {
	stdout: "pipe", stderr: "pipe", windowsHide: true,
});
const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
if (code !== 0) throw new Error(stderr);
console.log(JSON.stringify({ files: files.matches.map(match => match.path), lines: text.matches.map(match => match.line), jobs, names: stdout.trim().split(/\\r?\\n/) }));
`,
		);
		t.step("同时启动两个独立 SDK 进程，检查实际搜索结果与各自的 Windows 线程观测值");
		const reports = await Promise.all([t.run([process.execPath, script]), t.run([process.execPath, script])]);
		for (const report of reports) {
			t.check(report.code === 0, "原生搜索与系统线程观测均正常退出", report);
			const result = JSON.parse(report.stdout);
			t.equal(result.files, ["source.txt"]);
			t.equal(result.lines, ["NATIVE_SEARCH_RESULT"]);
			t.equal(result.jobs, 0);
			const workers = result.names.filter((name: string) => /^tokio-(?:rt|runtime)-worker$/.test(name));
			t.check(
				result.names.some((name: string) => name === "pi-fs-worker"),
				"能观测文件搜索的独立原生线程，避免空测量",
				result.names,
			);
			t.check(
				workers.length > 0 && workers.length <= 4,
				"已触发原生异步调度，且每个进程的通用 Tokio 线程不超过四个",
				result.names,
			);
		}
	}),
];
