import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CommandResult, Context } from "../helpers/suite";

export const bun = process.execPath;
export const canonicalAddon = "pi_natives.win32-x64.node";
export const releaseAddon = "pi_natives.win32-x64-modern.node";

export function windows(t: Context): void {
	if (process.platform !== "win32" || process.arch !== "x64") t.block("本组验收需要 Windows x64。");
}

export async function copySources(t: Context, files: string[]): Promise<void> {
	await Promise.all(files.map(file => Bun.write(path.join(t.cwd, file), Bun.file(path.join(t.root, file)))));
}

export async function rootScripts(t: Context, names: string[]): Promise<void> {
	const source = (await Bun.file(path.join(t.root, "package.json")).json()) as { scripts: Record<string, string> };
	for (const name of names)
		t.check(typeof source.scripts[name] === "string", `根命令 ${name} 存在`, source.scripts[name]);
	await Bun.write(
		path.join(t.cwd, "package.json"),
		JSON.stringify({
			private: true,
			type: "module",
			scripts: Object.fromEntries(names.map(name => [name, source.scripts[name]])),
		}),
	);
}

export async function isolatedEnv(t: Context): Promise<Record<string, string>> {
	const temp = path.join(t.dir, "release-temp");
	const local = path.join(t.dir, "release-appdata");
	await Promise.all([fs.mkdir(temp, { recursive: true }), fs.mkdir(local, { recursive: true })]);
	return {
		TEMP: temp,
		TMP: temp,
		TMPDIR: temp,
		LOCALAPPDATA: local,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: path.join(t.dir, "unused.gitconfig"),
		GIT_TERMINAL_PROMPT: "0",
		GIT_ALLOW_PROTOCOL: "file",
	};
}

export function succeeded(t: Context, result: CommandResult, action: string): string {
	t.check(result.code === 0, `${action} 成功退出`, result);
	return result.stdout.trim();
}

export function rejected(t: Context, result: CommandResult, reason: RegExp): void {
	t.check(result.code !== 0 && reason.test(result.stderr), `非零退出且诊断匹配 ${reason}`, result);
}

export async function loadableAddon(t: Context): Promise<string> {
	const file = path.join(t.root, "packages/natives/native", canonicalAddon);
	if (!(await Bun.file(file).exists())) t.block(`缺少本机已构建的测试输入 ${canonicalAddon}；不会现场构建或下载。`);
	const probe = await t.run([
		bun,
		"-e",
		"const m={exports:{}};process.dlopen(m,process.argv[1]);if(typeof m.exports.__piNativesBuildVersion!=='function')process.exit(1)",
		file,
	]);
	if (probe.code !== 0) t.block(`本机现有 addon 无法加载或没有版本印戳入口：${canonicalAddon}`);
	return file;
}

export const nativeScripts = [
	"scripts/bazel-natives.ts",
	"scripts/host-detect.ts",
	"scripts/stamp-native-version.ts",
	"packages/natives/native/version-sentinel.js",
];

export async function utilsAliases(t: Context): Promise<void> {
	const utils = path.join(t.root, "packages/utils/src");
	await Bun.write(
		path.join(t.cwd, "tsconfig.json"),
		JSON.stringify({ compilerOptions: { paths: { "@oh-my-pi/pi-utils/*": [path.join(utils, "*")] } } }),
	);
}

export function windowsTar(t: Context): string {
	return path.win32.join(t.env.SystemRoot ?? t.env.SYSTEMROOT ?? "C:\\Windows", "System32", "tar.exe");
}
