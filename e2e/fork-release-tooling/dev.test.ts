import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { bun, copySources, rootScripts, succeeded, utilsAliases, windows } from "./workspace";

export default [
	test("源码启动在执行命令的目录中查找文件", async (t: Context) => {
		windows(t);
		await rootScripts(t, ["dev", "devNoRust"]);
		// Keep native synchronization writes in the temporary checkout.
		await copySources(t, [
			"scripts/sync-omp-native.ts",
			"packages/natives/package.json",
			"packages/natives/native/loader-state.js",
			"packages/natives/native/embedded-addon.js",
			"packages/natives/native/offline-root.js",
			"packages/natives/native/version-sentinel.js",
		]);
		await utilsAliases(t);
		const agent = "packages/coding-agent";
		await fs.symlink(path.join(t.root, agent), path.join(t.cwd, agent), "junction");
		const subdir = path.join(t.cwd, "sample project");
		await Bun.write(path.join(t.cwd, "notes.txt"), "project: root\n");
		await Bun.write(path.join(subdir, "notes.txt"), "project: nested\n");
		for (const script of ["dev", "devNoRust"]) {
			for (const cwd of [t.cwd, subdir]) {
				t.step(`${script} 从 ${cwd} 启动`);
				const result = await t.run([bun, "run", script, "grep", "project", "notes.txt"], { cwd });
				const output = succeeded(t, result, script);
				const expected = cwd === t.cwd ? "project: root" : "project: nested";
				t.check(output.includes(expected), expected, output);
			}
		}
	}),
];
