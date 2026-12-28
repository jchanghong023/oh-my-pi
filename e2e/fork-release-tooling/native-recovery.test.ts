import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import {
	bun,
	canonicalAddon,
	copySources,
	isolatedEnv,
	loadableAddon,
	nativeScripts,
	rejected,
	succeeded,
	utilsAliases,
	windows,
} from "./workspace";

export default [
	test("Windows 原生模块替换及回滚失败会报告可用的恢复副本，重试成功后才清理", async (t: Context) => {
		windows(t);
		// The external compiler and filesystem failures are controlled. Real
		// stamp, install, rollback, probe and cleanup run from the build entry.
		const source = await loadableAddon(t);
		await copySources(t, [
			...nativeScripts,
			"scripts/windows-build-tools.ts",
			"packages/natives/package.json",
			"packages/natives/scripts/addon-install.ts",
			"packages/natives/scripts/build-bindings.ts",
			"packages/natives/scripts/gen-enums.ts",
			"packages/natives/native/index.js",
		]);
		await utilsAliases(t);
		const pkg = path.join(t.cwd, "packages/natives");
		const native = path.join(pkg, "native");
		const dest = path.join(native, canonicalAddon);
		const other = path.join(native, "pi_natives.win32-x64-modern.node.old.123.456");
		const stale = `${dest}.tmp.123`;
		await Promise.all([
			fs.copyFile(source, dest),
			Bun.write(other, "unresolved other variant"),
			Bun.write(path.join(t.cwd, "napi-fs-fault.ts"), Bun.file(path.join(import.meta.dir, "napi-fs-fault.ts"))),
			Bun.write(path.join(t.cwd, "bunfig.toml"), 'preload = ["./napi-fs-fault.ts"]\n'),
		]);
		const mock = path.join(t.cwd, "node_modules/@napi-rs/cli");
		await Bun.write(
			path.join(mock, "package.json"),
			JSON.stringify({ name: "@napi-rs/cli", version: "0.0.0", bin: { napi: "fixture.ts" } }),
		);
		await Bun.write(path.join(mock, "fixture.ts"), Bun.file(path.join(import.meta.dir, "napi-peer.ts")));
		const env = { ...(await isolatedEnv(t)), NAPI_FIXTURE_ADDON: source, NAPI_FIXTURE_NATIVE_DIR: native };
		const build = (mode: string) =>
			t.run([bun, "run", "build"], { cwd: pkg, env: { ...env, NAPI_FIXTURE_MODE: mode } });
		t.step("构建产物和回滚都无法写入原路径");
		const original = new Bun.CryptoHasher("sha256");
		for await (const bytes of Bun.file(source).stream()) original.update(bytes);
		const originalHash = original.digest("hex");
		const failed = await build("replacement-failure");
		rejected(
			t,
			failed,
			/fixture replacement denied.*Could not restore the previous addon \(fixture rollback denied\)/,
		);
		const saved = failed.stderr.match(/it remains at (.+?)(?=\r?\n|$)/)?.[1];
		t.check(
			typeof saved === "string" && saved.startsWith(`${dest}.old.`),
			"错误报告指向本模块的实际恢复副本",
			failed,
		);
		t.check(!(await Bun.file(dest).exists()), "回滚失败时未误报原路径已有模块", failed);
		const recovery = saved;
		await Bun.write(stale, "stale stage");
		for (const [mode, reason] of [
			["compiler-failure", /napi build failed \(exit 41\)[\s\S]*fixture Cargo failure/],
			["invalid-output", /cannot be loaded on this host/],
		] as const) {
			t.step(mode);
			rejected(t, await build(mode), reason);
			const recovered = new Bun.CryptoHasher("sha256");
			for await (const bytes of Bun.file(recovery).stream()) recovered.update(bytes);
			t.equal(recovered.digest("hex"), originalHash);
			t.equal(await Bun.file(other).text(), "unresolved other variant");
			t.check(!(await Bun.file(stale).exists()), "重试清除废弃的暂存文件但不删恢复副本", await fs.readdir(native));
		}
		const output = succeeded(t, await build("success"), "原生构建重试");
		t.check(output.includes("Bindings build complete."), "构建和加载校验全部完成", output);
		t.check(
			!(await Bun.file(recovery).exists()),
			"只在当前模块替换通过校验后移除其恢复副本",
			await fs.readdir(native),
		);
		t.equal(await Bun.file(other).text(), "unresolved other variant");
		const { version } = (await Bun.file(path.join(pkg, "package.json")).json()) as { version: string };
		t.equal(
			succeeded(
				t,
				await t.run([
					bun,
					"-e",
					"const m={exports:{}};process.dlopen(m,process.argv[1]);console.log(m.exports.__piNativesBuildVersion())",
					dest,
				]),
				"加载新装的原生模块",
			),
			version,
		);
	}),
];
