import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as path from "node:path";
import { runPluginCommand } from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/manager";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import * as piUtils from "@oh-my-pi/pi-utils";
import {
	mockSpawn,
	simulateInstall,
	usePluginEnv,
	writeLock,
	writeManifest,
	writePackage,
} from "./helpers/tcodingagen39-plugin-install";

describe("plugin install in company offline mode", () => {
	const env = usePluginEnv();
	const name = "@test/offline-plugin";

	beforeEach(() => {
		spyOn(piUtils, "isCompanyOffline").mockReturnValue(true);
	});

	test.each([
		[`${name}@2.0.0[feature]`, "1.0.0"],
		["https://github.com/TEST/Offline-Plugin#v2", "github:test/offline-plugin#v1"],
		["git@GIT.EXAMPLE.COM:test/plugin.git", "git+ssh://git@git.example.com:22/test/plugin.git"],
	])("rejects an online replacement via %s before contacting the source", async (spec, recorded) => {
		await writeManifest(env, { [name]: recorded });
		await writePackage(env, name, { version: "1.0.0" });
		await writeLock(env, name, "1.0.0");
		const subprocesses = mockSpawn(env);

		await expect(new PluginManager(env.root).install(spec, { force: true })).rejects.toThrow(/offline mode/);

		expect(subprocesses).toEqual([]);
		expect((await Bun.file(env.pkgJson).json()).dependencies).toEqual({ [name]: recorded });
		expect((await Bun.file(path.join(env.nodeModules, name, "package.json")).json()).version).toBe("1.0.0");
		expect((await Bun.file(env.lockfile).json()).plugins[name].version).toBe("1.0.0");
	});

	test("allows a first registry install", async () => {
		const spec = `${name}@2.0.0`;
		mockSpawn(env, () => simulateInstall(env, name, "2.0.0", { version: "2.0.0" }));

		await new PluginManager(env.root).install(spec);

		expect((await Bun.file(env.lockfile).json()).plugins[name].version).toBe("2.0.0");
	});

	test.each([
		["git+https://git.example.com/test/Offline-Plugin.git", "git+https://git.example.com/test/offline-plugin.git"],
		["git+https://git.example.com:8443/test/plugin.git", "git+https://git.example.com:9443/test/plugin.git"],
	])("allows a first Git install of %s alongside %s", async (spec, existingSpec) => {
		const separate = "@test/separate-plugin";
		await writeManifest(env, { [name]: existingSpec });
		await writePackage(env, name, { version: "1.0.0" });
		mockSpawn(env, async () => {
			await writeManifest(env, { [name]: existingSpec, [separate]: spec });
			await writePackage(env, separate, { version: "2.0.0" });
		});

		expect((await new PluginManager(env.root).install(spec)).name).toBe(separate);
		expect((await Bun.file(path.join(env.nodeModules, name, "package.json")).json()).version).toBe("1.0.0");
	});

	test("allows a local directory replacement but not re-installing that link from the registry", async () => {
		spyOn(MarketplaceManager.prototype, "listMarketplaces").mockResolvedValue([]);
		spyOn(console, "log").mockImplementation(() => undefined);
		await writePackage(env, name, { version: "1.0.0" });
		const source = path.join(env.root, "local-source");
		await Bun.write(path.join(source, "package.json"), JSON.stringify({ name, version: "2.0.0" }));
		const subprocesses = mockSpawn(env);

		await runPluginCommand({ action: "install", args: [source], flags: { json: true } });
		await expect(new PluginManager(env.root).install(name)).rejects.toThrow(/offline mode/);

		expect(subprocesses).toEqual([]);
		expect((await Bun.file(path.join(env.nodeModules, name, "package.json")).json()).version).toBe("2.0.0");
		expect((await Bun.file(env.lockfile).json()).plugins[name].version).toBe("2.0.0");
	});

	test("protects shared marketplace copies with known or resolved versions without blocking separate installs", async () => {
		const market = path.join(env.root, "market");
		const catalogPath = path.join(market, ".claude-plugin", "marketplace.json");
		const installedRegistryPath = path.join(env.root, "marketplace-state", "installed_plugins.json");
		const options = {
			marketplacesRegistryPath: path.join(env.root, "marketplaces.json"),
			installedRegistryPath,
			marketplacesCacheDir: path.join(env.root, "marketplace-cache"),
			pluginsCacheDir: path.join(env.root, "plugin-cache"),
		};
		const manager = new MarketplaceManager({
			...options,
			projectInstalledRegistryPath: path.join(env.root, "project-a", "installed_plugins.json"),
		});
		const catalog = { name: "test-market", owner: { name: "Test" } };
		const plugin = { name: "demo", version: "1.0.0" };
		await Bun.write(catalogPath, JSON.stringify({ ...catalog, plugins: [{ ...plugin, source: "./plugin" }] }));
		await Bun.write(path.join(market, "plugin", "package.json"), JSON.stringify(plugin));
		const marketplace = await manager.addMarketplace(market);
		const installed = await manager.installPlugin("demo", "test-market", { scope: "project" });
		const remotePlugin = { ...plugin, source: { source: "github", repo: "test/demo" } };
		await Bun.write(marketplace.catalogPath, JSON.stringify({ ...catalog, plugins: [remotePlugin] }));
		let resolvedVersion = "1.0.0";
		const remote = spyOn(vcs, "clone").mockImplementation(async (_url, clonePath) => {
			await Bun.write(
				path.join(clonePath, "package.json"),
				JSON.stringify({ name: "Demo", version: resolvedVersion }),
			);
		});

		await expect(manager.installPlugin("demo", "test-market", { scope: "project", force: true })).rejects.toThrow(
			/offline mode/,
		);
		const otherManager = new MarketplaceManager({
			...options,
			projectInstalledRegistryPath: path.join(env.root, "project-b", "installed_plugins.json"),
		});
		await Bun.write(
			marketplace.catalogPath,
			JSON.stringify({ ...catalog, plugins: [{ ...remotePlugin, name: "Demo" }] }),
		);
		await expect(otherManager.installPlugin("Demo", "test-market", { scope: "project" })).rejects.toThrow(
			/offline mode/,
		);
		expect(remote).not.toHaveBeenCalled();

		await Bun.write(
			marketplace.catalogPath,
			JSON.stringify({ ...catalog, plugins: [{ name: "Demo", source: remotePlugin.source }] }),
		);
		// With no catalog version, the same remote source can either overwrite the old copy or install separately.
		await expect(otherManager.installPlugin("Demo", "test-market", { scope: "project" })).rejects.toThrow(
			/offline mode/,
		);
		expect(await otherManager.listInstalledPlugins()).toEqual([]);
		resolvedVersion = "2.0.0";
		const other = await otherManager.installPlugin("Demo", "test-market", { scope: "project" });
		expect(other.version).toBe("2.0.0");
		expect(await Bun.file(path.join(installed.installPath, "package.json")).json()).toEqual(plugin);

		const parallel = { name: "parallel-demo", version: "3.0.0" };
		await Bun.write(
			marketplace.catalogPath,
			JSON.stringify({ ...catalog, plugins: [{ ...parallel, source: remotePlugin.source }] }),
		);
		const waiting = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		remote
			.mockImplementationOnce(async (_url, clonePath) => {
				waiting.resolve();
				await resume.promise;
				await Bun.write(path.join(clonePath, "package.json"), JSON.stringify({ ...parallel, description: "late" }));
			})
			.mockImplementationOnce(async (_url, clonePath) => {
				await Bun.write(path.join(clonePath, "package.json"), JSON.stringify(parallel));
			});
		const startedFirst = otherManager.installPlugin(parallel.name, "test-market", { scope: "project" });
		await Promise.race([waiting.promise, startedFirst]);
		const completedFirst = await manager
			.installPlugin(parallel.name, "test-market", { scope: "project" })
			.finally(resume.resolve);
		await expect(startedFirst).rejects.toThrow(/offline mode/);
		expect(await Bun.file(path.join(completedFirst.installPath, "package.json")).json()).toEqual(parallel);
	});
});
