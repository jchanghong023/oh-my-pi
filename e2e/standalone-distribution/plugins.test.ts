import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { isolatedCli, mockRelease } from "./fixture";

const name = "distribution-plugin";
const market = "distribution-fixture";
const id = `${name}@${market}`;

async function localMarketplace(t: Context) {
	const folder = path.join(t.dir, "market");
	const local = path.join(folder, "plugin");
	await fs.mkdir(local, { recursive: true });
	const catalog = path.join(folder, ".claude-plugin", "marketplace.json");
	const manifest = path.join(local, "package.json");
	const registered = path.join(t.cwd, ".omp", "plugins", "installed_plugins.json");
	const mock = mockRelease(t);
	const env = { ...mock.env, PATH: t.cwd, PATHEXT: ".EXE" };
	let added = false;
	const entry = async (source: string | { source: "url"; url: string; sha: string }, version?: string) => {
		await Bun.write(
			catalog,
			JSON.stringify({ name: market, owner: { name: "Fixture" }, plugins: [{ name, version, source }] }),
		);
		if (added) {
			const refreshed = await isolatedCli(t, ["plugin", "marketplace", "update", market], env);
			t.check(
				refreshed.code === 0 && refreshed.stdout.includes(`Updated marketplace: ${market}`),
				"从隔离市场刷新变更后的目录",
				refreshed,
			);
		}
	};
	const setLocal = async (version: string) => {
		await Bun.write(manifest, JSON.stringify({ name, version, description: `local ${version}` }));
		await entry("./plugin", version);
	};
	await setLocal("1.0.0");
	for (const args of [
		["plugin", "marketplace", "add", folder],
		["plugin", "install", id, "--scope", "project"],
	]) {
		const result = await isolatedCli(t, args, env);
		t.check(result.code === 0, `由公开入口准备独立项目中的插件：omp ${args.join(" ")}`, result);
	}
	added = true;
	return { env, registered, entry, setLocal };
}

interface Registry {
	plugins: Record<string, { installPath: string; version: string }[]>;
}

async function pluginAt(registry: string) {
	const { plugins } = (await Bun.file(registry).json()) as Registry;
	const [plugin] = plugins[id];
	return (await Bun.file(path.join(plugin.installPath, "package.json")).json()) as {
		name: string;
		version: string;
		description: string;
	};
}

async function gitReleases(t: Context) {
	const git = Bun.which("git", { PATH: t.env.PATH });
	if (!git) t.block("没有 Git CLI 可为 loopback 市场准备可实际克隆的测试仓库");
	const env = {
		PATH: path.dirname(git),
		OMP_E2E_GIT_PATH: path.dirname(git),
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: path.join(t.dir, "isolated.gitconfig"),
		GIT_TERMINAL_PROMPT: "0",
		GIT_ALLOW_PROTOCOL: "file:http",
	};
	const root = path.join(t.dir, "git-http");
	await fs.mkdir(root);
	const requests: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			requests.push(pathname);
			if (
				request.method !== "GET" ||
				!/^\/(?:same|next)\.git\/(?:HEAD|info\/refs|objects\/(?:info\/packs|[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:pack|idx)))$/.test(
					pathname,
				)
			) {
				return new Response(null, { status: 404 });
			}
			const file = Bun.file(path.join(root, pathname.slice(1)));
			return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 });
		},
	});
	t.defer(() => server.stop(true));
	const runGit = async (cwd: string, args: string[]) => {
		const result = await t.run([git, ...args], { cwd, env });
		t.check(result.code === 0, `在临时 Git 仓库执行 ${args[0]}`, result);
		return result.stdout.trim();
	};
	return {
		env,
		requests,
		async create(label: "same" | "next", version: string) {
			const source = path.join(t.dir, label);
			const bare = path.join(root, `${label}.git`);
			await fs.mkdir(source);
			await runGit(source, ["init", "--template=", "-b", "main"]);
			await Bun.write(
				path.join(source, "package.json"),
				JSON.stringify({ name, version, description: `remote ${label}` }),
			);
			await runGit(source, ["add", "package.json"]);
			await runGit(source, [
				"-c",
				"user.name=distribution fixture",
				"-c",
				"user.email=distribution@example.test",
				"commit",
				"--no-gpg-sign",
				"-m",
				"fixture",
			]);
			const sha = await runGit(source, ["rev-parse", "HEAD"]);
			await runGit(source, ["clone", "--bare", source, bare]);
			await runGit(bare, ["update-server-info"]);
			return { source: "url" as const, url: `${server.url.href}${label}.git`, sha };
		},
	};
}

export default [
	test("公司内网仍允许从模拟 npm 仓库首次安装该插件", async (t: Context) => {
		const mock = mockRelease(t);
		const version = "1.2.3";
		const manifest = { name, version, description: "registry first install" };
		const tarball = await new Bun.Archive(
			{
				"package/package.json": JSON.stringify(manifest),
				"package/fixture.txt": "received from the simulated registry",
			},
			{ compress: "gzip" },
		).bytes();
		const integrity = `sha512-${new Bun.CryptoHasher("sha512").update(tarball).digest("base64")}`;
		const distPath = `/${name}/-/${name}-${version}.tgz`;
		const requests: string[] = [];
		const npm = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const url = new URL(request.url);
				requests.push(url.pathname);
				if (request.method !== "GET") return new Response(null, { status: 405 });
				if (url.pathname === distPath) return new Response(tarball);
				if (url.pathname !== `/${name}`) return new Response(null, { status: 404 });
				return Response.json({
					name,
					"dist-tags": { latest: version },
					versions: {
						[version]: { ...manifest, dist: { tarball: new URL(distPath, url.origin).href, integrity } },
					},
				});
			},
		});
		t.defer(() => npm.stop(true));
		const pluginRoot = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "plugins");
		await fs.mkdir(pluginRoot, { recursive: true });
		await Bun.write(path.join(pluginRoot, "bunfig.toml"), `[install]\nregistry = ${JSON.stringify(npm.url.href)}\n`);
		const result = await isolatedCli(t, ["plugin", "install", `${name}@${version}`], {
			...mock.env,
			PATH: t.cwd,
			OMP_OFFLINE: "1",
			NPM_CONFIG_REGISTRY: npm.url.href,
			BUN_INSTALL_CACHE_DIR: path.join(t.dir, "npm-cache"),
		});
		t.check(
			result.code === 0 && result.stdout.includes(`Installed ${name}@${version}`),
			"首次安装不会被在线覆盖限制拦截",
			result,
		);
		t.equal(requests, [`/${name}`, distPath]);
		t.equal(
			await Bun.file(path.join(pluginRoot, "node_modules", name, "fixture.txt")).text(),
			"received from the simulated registry",
		);
		t.equal((await Bun.file(path.join(pluginRoot, "package.json")).json()).dependencies[name], version);
	}),
	test("普通模式检查插件更新不写盘，手动更新后项目插件切到新附件", async (t: Context) => {
		const fixture = await localMarketplace(t);
		await fixture.setLocal("2.0.0");
		const preview = await isolatedCli(t, ["update", "--plugins", "--check"], fixture.env);
		t.check(
			preview.code === 0 && preview.stdout.includes(`${id} (project): 1.0.0 -> 2.0.0`),
			"检查命令报告目标版本",
			preview,
		);
		t.equal((await pluginAt(fixture.registered)).version, "1.0.0");
		const updated = await isolatedCli(t, ["update", "--plugins"], fixture.env);
		t.check(
			updated.code === 0 && updated.stdout.includes(`${id} (project): 1.0.0 -> 2.0.0`),
			"正常更新保持插件升级能力",
			updated,
		);
		t.equal(await pluginAt(fixture.registered), { name, version: "2.0.0", description: "local 2.0.0" });
	}),
	test(
		"内网市场首次获取未知版本时不覆盖其他范围的同版本副本，仍可安装不同版本",
		async (t: Context) => {
			const fixture = await localMarketplace(t);
			const source = await gitReleases(t);
			const same = await source.create("same", "1.0.0");
			const next = await source.create("next", "2.0.0");
			const env = { ...fixture.env, ...source.env, OMP_OFFLINE: "1" };
			const installUser = ["plugin", "install", id, "--scope", "user", "--force"];
			const userRegistry = path.join(
				t.env.OMP_CONFIG_ROOT,
				"profiles",
				t.profile,
				"plugins",
				"installed_plugins.json",
			);
			const old = await pluginAt(fixture.registered);

			t.step("声明同版本时在读取 Git 之前拒绝跨范围覆盖");
			await fixture.entry(same, "1.0.0");
			const known = await isolatedCli(t, installUser, env);
			t.check(
				known.code !== 0 &&
					known.stderr.includes(`Cannot replace installed plugin "${id}" from an online source in offline mode`),
				"禁止覆盖项目范围的同版本副本",
				known,
			);
			t.equal(source.requests, []);

			t.step("未声明版本时实际获取源；发现同版本仍拒绝写入用户范围或覆盖项目文件");
			await fixture.entry(same);
			const sameVersion = await isolatedCli(t, installUser, env);
			t.check(
				sameVersion.code !== 0 &&
					sameVersion.stderr.includes(
						`Cannot replace installed plugin "${id}" from an online source in offline mode`,
					),
				"获取版本后仍拒绝共享缓存覆盖",
				sameVersion,
			);
			t.check(source.requests.includes("/same.git/info/refs"), "仅向隔离 Git 源发出必要的首次获取", source.requests);
			t.equal(await Bun.file(userRegistry).exists(), false);
			t.equal(await pluginAt(fixture.registered), old);

			t.step("实际源为不同版本时首次安装用户副本，保留原项目副本");
			await fixture.entry(next);
			const different = await isolatedCli(t, installUser, env);
			t.check(
				different.code === 0 && different.stdout.includes(`Installed ${name} from ${market} (2.0.0)`),
				"允许不覆盖其他范围的在线首次安装",
				different,
			);
			t.check(source.requests.includes("/next.git/info/refs"), "新版本来自隔离 Git 服务", source.requests);
			t.equal(await pluginAt(userRegistry), { name, version: "2.0.0", description: "remote next" });
			t.equal(await pluginAt(fixture.registered), old);
		},
		{ timeoutMs: 45_000 },
	),
];
