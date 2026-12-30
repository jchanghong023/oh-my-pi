import * as fs from "node:fs/promises";
import * as nodePath from "node:path";
import { type Context, test } from "../helpers/suite";

async function put(root: string, file: string, contents = "") {
	const path = nodePath.join(root, file);
	await fs.mkdir(nodePath.dirname(path), { recursive: true });
	await fs.writeFile(path, contents);
}

async function fixture(t: Context) {
	const root = t.cwd;
	await fs.mkdir(nodePath.join(root, "e2e"), { recursive: true });
	await fs.cp(nodePath.join(t.root, "e2e", "run.ts"), nodePath.join(root, "e2e", "run.ts"));
	await fs.cp(nodePath.join(t.root, "e2e", "helpers"), nodePath.join(root, "e2e", "helpers"), { recursive: true });
	// Keep discovery and imports inside this project, except for dependencies.
	const modules = nodePath.join(root, "node_modules");
	await fs.symlink(nodePath.join(t.root, "node_modules"), modules, process.platform === "win32" ? "junction" : "dir");
	t.defer(() => fs.unlink(modules));
	await put(
		root,
		"package.json",
		JSON.stringify({ private: true, type: "module", scripts: { e2e: "bun e2e/run.ts" } }),
	);
	await put(
		root,
		"fixture/support.ts",
		`import { join } from "node:path";
		export { test } from "../e2e/helpers/suite";
		export const pass = name => async t => {
			const file = Bun.file(join(import.meta.dir, name + ".invoked"));
			await Bun.write(file, t.profile);
			t.check(["debug1", "debug2"].includes(await file.text()), "使用验收配置", t.profile);
		};`,
	);
	await fs.mkdir(nodePath.join(root, "config"));
	return root;
}

async function spec(root: string, id: string) {
	await put(root, `openspec/specs/${id}/spec.md`, `# ${id}\n`);
}

async function suite(root: string, file: string, body: string) {
	const relative = "../".repeat(file.split("/").length);
	await put(root, `e2e/${file}.test.ts`, `import { pass, test } from "${relative}fixture/support";\n${body}`);
}

function status(t: Context, stdout: string, id: string, name: string) {
	const row = stdout.split(/\r?\n/).find(line => line.startsWith("PASS ") && line.includes(id) && line.includes(name));
	t.check(
		row && /\bdebug[12]\b/.test(row) && /\d+(?:\.\d+)?\s*ms\b/.test(row),
		`PASS ${id} ${name}：Profile 和毫秒耗时`,
		stdout,
	);
}

function summary(t: Context, stdout: string, id: string, pass: number) {
	const counts = { pass, fail: 0, skip: 0, blocked: 0 };
	const row = stdout.split(/\r?\n/).find(line => line.startsWith(`${id} `) && /\bpass=/.test(line));
	t.check(
		row &&
			/\d+(?:\.\d+)?\s*ms\b/.test(row) &&
			Object.entries(counts).every(([key, value]) => new RegExp(`\\b${key}=${value}\\b`).test(row)),
		`${id} 汇总包含 ${JSON.stringify(counts)} 和毫秒耗时`,
		stdout,
	);
}

export default [
	test("运行器限于现行规格：全选、规格、文件、用例名逐级收窄", async (t: Context) => {
		const root = await fixture(t);
		await spec(root, "main");
		await spec(root, "nested");
		await spec(root, "nested/other");
		await put(root, "openspec/changes/proposed/specs/draft/spec.md");
		await put(root, "openspec/changes/archive/old/specs/obsolete/spec.md");
		await suite(
			root,
			"main/commands",
			'export default [test("选择入口之一", pass("one")), test("选择入口之二", pass("two"))];',
		);
		await suite(root, "main/second", 'export default [test("同规格另一个文件", pass("three"))];');
		await suite(root, "nested/other/actions", 'export default [test("另一份嵌套规格", pass("four"))];');
		await suite(root, "nested/parent", 'export default [test("父规格自身行为", pass("five"))];');
		const cases = [
			["main", "选择入口之一", "one"],
			["main", "选择入口之二", "two"],
			["main", "同规格另一个文件", "three"],
			["nested/other", "另一份嵌套规格", "four"],
			["nested", "父规格自身行为", "five"],
		] as const;
		const selections: [string[], number[]][] = [
			[[], [0, 1, 2, 3, 4]],
			[["main"], [0, 1, 2]],
			[["main/commands"], [0, 1]],
			[["main/commands", "-t", "之一"], [0]],
		];
		for (const [args, selected] of selections) {
			t.step(`选择 ${args.join(" ") || "全部"}`);
			const result = await t.run([process.execPath, "run", "e2e", ...args], {
				cwd: root,
				env: { OMP_CONFIG_ROOT: nodePath.join(root, "config") },
			});
			t.check(result.code === 0, "所选范围成功", result);
			for (const [i, [id, name, marker]] of cases.entries()) {
				const file = nodePath.join(root, "fixture", `${marker}.invoked`);
				t.equal(await Bun.file(file).exists(), selected.includes(i));
				if (!selected.includes(i)) continue;
				status(t, result.stdout, id, name);
				await fs.unlink(file);
			}
			const mainCount = selected.filter(i => i < 3).length;
			summary(t, result.stdout, "main", mainCount);
			if (selected.includes(3)) summary(t, result.stdout, "nested/other", 1);
			if (selected.includes(4)) summary(t, result.stdout, "nested", 1);
		}
	}),
];
