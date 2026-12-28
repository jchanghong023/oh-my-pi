import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { bun, copySources, isolatedEnv, succeeded, windows, windowsTar } from "./workspace";

export default [
	test("原生核心发布清单包含加载链中的模块与声明，按清单打包后可导入加载器", async (t: Context) => {
		windows(t);
		const native = "packages/natives/native";
		const modules = (await fs.readdir(path.join(t.root, native), { withFileTypes: true }))
			.filter(entry => entry.isFile() && /\.(?:js|d\.ts)$/.test(entry.name))
			.map(entry => `${native}/${entry.name}`);
		await copySources(t, [
			"scripts/ci-release-publish.ts",
			"scripts/fix-emit-extensions.ts",
			"packages/natives/scripts/gen-npm-packages.ts",
			"packages/natives/package.json",
			"packages/natives/README.md",
			"packages/natives/THIRD-PARTY-NOTICES.txt",
			"LICENSE",
			...modules,
		]);
		const env = await isolatedEnv(t);
		const emptyPath = path.join(t.dir, "no-publish-tools");
		await fs.mkdir(emptyPath);
		await Bun.write(path.join(t.cwd, "bunfig.toml"), '[install]\nregistry = "http://127.0.0.1:1"\n');
		// Only the core's workspace exists. The real CI dry run reports the native
		// manifest; unrelated package preparation is expected to fail in this fixture.
		const result = await t.run([bun, "--no-install", "scripts/ci-release-publish.ts", "--dry-run"], {
			env: { ...env, PATH: emptyPath },
		});
		t.check(result.code !== 0 && result.stderr.includes("Publishing nothing"), "隔离工作区不会进入发布阶段", result);
		const reported = result.stdout.match(
			/DRY RUN native core manifest rewrite \(packages\/natives\)\r?\n(\{[\s\S]*?\r?\n\})/,
		)?.[1];
		t.check(reported, "发布入口输出原生核心清单", result);
		const manifest = JSON.parse(reported) as { files: string[]; optionalDependencies: Record<string, string> };
		const loader = await Bun.file(path.join(t.cwd, native, "loader-state.js")).text();
		const siblings = new Bun.Transpiler({ loader: "js" })
			.scanImports(loader)
			.filter(entry => entry.kind === "import-statement" && /^\.\/[^/]+\.js$/.test(entry.path))
			.map(entry => entry.path.slice(2));
		t.check(siblings.includes("offline-root.js"), "加载器静态引用内网原生目录模块", siblings);
		const required = ["loader-state.js", "loader-state.d.ts", "offline-root.d.ts", ...siblings];
		// Embedded-addon is a generated runtime-only entry. Every other sibling's
		// declaration belongs in the distribution, whether or not npm auto-includes it.
		for (const file of siblings)
			if (file !== "embedded-addon.js" && file !== "offline-root.js") required.push(file.replace(/\.js$/, ".d.ts"));
		for (const file of required)
			t.check(manifest.files.includes(`native/${file}`), `${file} 列在发布清单`, manifest.files);

		const pkg = path.join(t.cwd, "packages/natives");
		const source = (await Bun.file(path.join(pkg, "package.json")).json()) as {
			name: string;
			version: string;
			type: string;
			main: string;
			exports: unknown;
			types: string;
		};
		await fs.copyFile(path.join(t.cwd, "LICENSE"), path.join(pkg, "LICENSE"));
		// Pack the generated file manifest without workspace development dependencies
		// or lifecycle scripts. Pack and extract never install any optional leaf.
		const { name, version, type, main, exports, types } = source;
		await Bun.write(
			path.join(pkg, "package.json"),
			JSON.stringify({ name, version, type, main, exports, types, ...manifest }),
		);
		const output = path.join(t.dir, "packed-native");
		await fs.mkdir(output);
		succeeded(
			t,
			await t.run([bun, "pm", "pack", "--ignore-scripts", "--destination", output], { cwd: pkg, env }),
			"原生核心本地打包",
		);
		const archives = (await fs.readdir(output)).filter(file => file.endsWith(".tgz"));
		t.equal(archives.length, 1);
		succeeded(t, await t.run([windowsTar(t), "-xf", path.join(output, archives[0]!), "-C", output]), "解包原生核心");
		const archivedNative = path.join(output, "package", "native");
		const packed = await fs.readdir(archivedNative);
		for (const file of required) t.check(packed.includes(file), `${file} 实际在原生核心包`, packed);
		// Select the loader from the runtime-created archive, not the workspace.
		const imported = await t.run(
			[
				bun,
				"--no-install",
				"-e",
				'import * as m from "./loader-state.js"; console.log(typeof m.resolveLoaderCandidates)',
			],
			{ cwd: archivedNative, env },
		);
		t.equal(succeeded(t, imported, "从解包目录导入真实加载链"), "function");
	}),
];
