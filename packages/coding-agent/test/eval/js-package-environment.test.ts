import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as dirs from "@oh-my-pi/pi-utils/dirs";
import * as piUtils from "@oh-my-pi/pi-utils";
import { ptree, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { disposeAllVmContexts } from "../../src/eval/js/context-manager";
import { executeJs } from "../../src/eval/js/executor";
import type { JsExecutorOptions } from "../../src/eval/js/executor";
import { installJsPackages, resolveJsPackageEnvironment } from "../../src/eval/js/package-installer";
import { resolveExecutablePath } from "../../src/subprocess/worker-client";
import type { ToolSession } from "../../src/tools";
import { beginSettingsTest, restoreSettingsTestState } from "../helpers/settings-test-state";

/** Executor options for a fresh eval session rooted at `cwd`. */
function evalOptions(cwd: string, prefix: string, autoProvision = true): JsExecutorOptions {
	const sessionId = `${prefix}:${crypto.randomUUID()}`;
	const session: ToolSession = {
		cwd,
		hasUI: false,
		settings: Settings.isolated({
			"eval.autoProvision": autoProvision,
			"task.isolation.enabled": false,
			"task.enableLsp": true,
		}),
		taskDepth: 0,
		enableLsp: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getActiveModelString: () => "p/active",
		getModelString: () => "p/fallback",
		getArtifactsDir: () => null,
		getSessionId: () => sessionId,
		getEvalSessionId: () => sessionId,
	};
	return { cwd, sessionId, session };
}

function canResolve(specifier: string, fromDir: string): boolean {
	try {
		Bun.resolveSync(specifier, fromDir);
		return true;
	} catch {
		return false;
	}
}

/**
 * Picks a package OMP itself resolves but none of `roots` can. Prefers `@babel/parser`; a stray
 * `node_modules` above a root (e.g. `npm i` run in the Windows profile dir) legitimately puts
 * it in that root's ancestry, so fall back to any other package installed for OMP.
 */
function ompOnlyPackage(...roots: string[]): string {
	const ompDir = path.resolve(import.meta.dir, "../..");
	const repoModules = path.resolve(ompDir, "../../node_modules");
	const candidates = [
		"@babel/parser",
		...fsSync.readdirSync(repoModules).filter(name => !name.startsWith(".") && !name.startsWith("@")),
	];
	const picked = candidates.find(name => canResolve(name, ompDir) && !roots.some(root => canResolve(name, root)));
	if (!picked) throw new Error(`Every OMP dependency is also resolvable from ${roots.join(" or ")}`);
	return picked;
}

describe("persistent JavaScript package environments", () => {
	const managedRoots: string[] = [];

	afterEach(async () => {
		await disposeAllVmContexts();
		await Promise.all(
			managedRoots
				.splice(0)
				.flatMap(root => [
					fs.rm(root, { recursive: true, force: true }),
					fs.rm(`${root}.install.lock`, { force: true }),
				]),
		);
	});

	it("moves managed setup to persistent storage without replaying a package command", async () => {
		using workspace = TempDir.createSync("omp-js-package-fallback-");
		const blocked = workspace.join("blocked");
		const persistent = workspace.join("persistent");
		await Bun.write(blocked, "not a directory");
		const cache = spyOn(dirs, "getAgentCacheDir").mockReturnValue(blocked);
		const fallback = spyOn(dirs, "intranetFallbackPath").mockReturnValue(persistent);
		const failure = Object.assign(new Error("installation failed"), { code: "ENOSPC" });
		const install = spyOn(ptree, "exec").mockRejectedValue(failure);
		try {
			await expect(
				installJsPackages({ cwd: workspace.path(), packages: ["sample"], autoProvision: true }),
			).rejects.toBe(failure);
			expect(install).toHaveBeenCalledTimes(1);
			expect(await Bun.file(path.join(persistent, "package.json")).exists()).toBe(true);
			expect(resolveJsPackageEnvironment(workspace.path()).root).toBe(persistent);
		} finally {
			install.mockRestore();
			fallback.mockRestore();
			cache.mockRestore();
		}
	});

	it("reuses previously installed persistent packages without running the package manager", async () => {
		using workspace = TempDir.createSync("omp-js-package-reopen-");
		const shared = workspace.join("shared");
		const persistent = workspace.join("persistent");
		await Bun.write(path.join(persistent, "node_modules", "local-fixture", "index.js"), "export default 42;");
		using cache = spyOn(dirs, "getAgentCacheDir").mockReturnValue(shared);
		using fallback = spyOn(dirs, "intranetFallbackPath").mockImplementation(target =>
			target.startsWith(shared + path.sep) ? persistent : undefined,
		);
		const result = await installJsPackages({ cwd: workspace.path(), packages: [], autoProvision: false });
		expect(Bun.resolveSync("local-fixture", result.environment.root)).toBe(
			path.join(persistent, "node_modules", "local-fixture", "index.js"),
		);
	});

	it("reaches the project package manager once when the shared cache is unavailable", async () => {
		using workspace = TempDir.createSync("omp-js-project-lock-");
		const blocked = workspace.join("blocked-shm");
		await Bun.write(blocked, "not a directory");
		const cache = spyOn(dirs, "getAgentCacheDir").mockReturnValue(blocked);
		const persistent = spyOn(dirs, "intranetFallbackPath").mockReturnValue(workspace.join("project-lock"));
		const failure = new Error("package manager diagnostic");
		const install = spyOn(ptree, "exec").mockRejectedValue(failure);
		try {
			await expect(
				installJsPackages({
					cwd: workspace.path(),
					environment: "project",
					packages: ["sample"],
					autoProvision: true,
				}),
			).rejects.toBe(failure);
			expect(install).toHaveBeenCalledTimes(1);
		} finally {
			install.mockRestore();
			persistent.mockRestore();
			cache.mockRestore();
		}
	});

	it("refuses an implicit managed environment bootstrap when auto-provisioning is disabled", async () => {
		using workspace = TempDir.createSync("omp-js-package-policy-");
		const environment = resolveJsPackageEnvironment(workspace.path());
		managedRoots.push(environment.root);

		const result = await executeJs("", {
			...evalOptions(workspace.path(), "js-package-policy", false),
			packages: ["package-that-must-not-be-fetched"],
		});
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("eval.autoProvision is disabled");
		await expect(fs.access(path.join(environment.root, "package.json"))).rejects.toBeDefined();
	});

	it("resolves file imports from the filename while preserving cwd and repeat execution", async () => {
		using workspace = TempDir.createSync("omp-js-file-workspace-");
		using scriptDir = TempDir.createSync("omp-js-file-script-");
		const filename = path.join(scriptDir.path(), "loaded.ts");
		const source = [
			'import { amount } from "./sibling.ts";',
			"globalThis.fileLoadCount = (globalThis.fileLoadCount ?? 0) + 1;",
			"var fileLoadedValue = fileSeed + amount;",
			"function fileAnswer() { return fileLoadedValue; }",
			"var fileObservedCwd = process.cwd();",
		].join("\n");
		await Bun.write(path.join(scriptDir.path(), "sibling.ts"), "export const amount = 2;\n");
		await Bun.write(filename, source);

		const options = evalOptions(workspace.path(), "js-file");
		await executeJs("var fileSeed = 10;", options);
		const first = await executeJs(source, { ...options, filename });
		const second = await executeJs(source, { ...options, filename });
		for (const result of [first, second]) {
			expect(result.exitCode).toBe(0);
			expect(result.output).not.toContain(source);
		}

		const reloadSource = "fileLoadedValue += 1; fileLoadedValue;";
		await Bun.write(filename, reloadSource);
		const reloaded = await executeJs(reloadSource, { ...options, filename });
		expect(reloaded.output.trim()).toBe("13");

		const retained = await executeJs("JSON.stringify([fileAnswer(), fileObservedCwd, fileLoadCount])", options);
		expect(JSON.parse(retained.output.trim())).toEqual([13, await fs.realpath(workspace.path()), 2]);
	});

	it("does not resolve a missing project package from OMP's own dependencies", async () => {
		// Dynamic import is the behavior under test: a static import would be
		// resolved by this test module's own dependency graph.
		using workspace = TempDir.createSync("omp-js-package-missing-");
		// The eval falls back to the managed environment, which lives under the agent cache dir (the agent dir, by
		// default in HOME, unless XDG caching is on), so a `node_modules` beside it would supply the package. Root
		// the agent dir in the workspace instead; a custom agent dir never takes the XDG location.
		const settingsState = beginSettingsTest();
		setAgentDir(workspace.join("agent"));
		try {
			// The package must be missing from both roots the eval resolves from: the project and its fallback.
			const { packageRoot } = resolveJsPackageEnvironment(workspace.path());
			if (packageRoot === undefined) throw new Error("The managed JS package environment has no fallback root");
			const specifier = ompOnlyPackage(workspace.path(), packageRoot);
			const options = evalOptions(workspace.path(), "js-package-missing");
			const result = await executeJs(`await import(${JSON.stringify(specifier)})`, options);
			expect(result.exitCode).toBe(1);
			expect(result.output).toContain("JS package environment fallback");
		} finally {
			restoreSettingsTestState(settingsState);
		}
	});

	it("prefers a real bun on PATH for package installs", async () => {
		using workspace = TempDir.createSync("omp-js-package-bun-path-");
		const environment = resolveJsPackageEnvironment(workspace.path());
		managedRoots.push(environment.root);
		const realBun = path.join(workspace.path(), "bin", "bun");
		const actualWhich = piUtils.$which;
		using which = spyOn(piUtils, "$which").mockImplementation(command =>
			command === "bun" ? realBun : actualWhich(command),
		);
		using install = spyOn(ptree, "exec").mockResolvedValue({ ok: true, stdout: "", stderr: "", exitCode: 0 });

		await installJsPackages({ cwd: workspace.path(), packages: ["sample"], autoProvision: true });

		expect(install).toHaveBeenCalledTimes(1);
		const [argv, options] = install.mock.calls[0]!;
		expect(argv).toEqual([realBun, "add", "--cwd", environment.root, "--ignore-scripts", "sample"]);
		expect(options?.env?.BUN_BE_BUN).toBeUndefined();
	});

	it("falls back to re-entering the executable when no bun is on PATH", async () => {
		using workspace = TempDir.createSync("omp-js-package-bun-fallback-");
		const environment = resolveJsPackageEnvironment(workspace.path());
		managedRoots.push(environment.root);
		const actualWhich = piUtils.$which;
		using which = spyOn(piUtils, "$which").mockImplementation(command =>
			command === "bun" ? null : actualWhich(command),
		);
		using install = spyOn(ptree, "exec").mockResolvedValue({ ok: true, stdout: "", stderr: "", exitCode: 0 });

		await installJsPackages({ cwd: workspace.path(), packages: ["sample"], autoProvision: true });

		expect(install).toHaveBeenCalledTimes(1);
		const [argv, options] = install.mock.calls[0]!;
		expect(argv?.[0]).toBe(resolveExecutablePath());
		expect(options?.env?.BUN_BE_BUN).toBe("1");
	});

	it("tells the model to install bun when the executable has no Bun CLI", async () => {
		using workspace = TempDir.createSync("omp-js-package-no-bun-cli-");
		const environment = resolveJsPackageEnvironment(workspace.path());
		managedRoots.push(environment.root);
		const actualWhich = piUtils.$which;
		using which = spyOn(piUtils, "$which").mockImplementation(command =>
			command === "bun" ? null : actualWhich(command),
		);
		using install = spyOn(ptree, "exec").mockResolvedValue({
			ok: false,
			stdout: "",
			stderr: "error: BUN_BE_BUN is set, but this executable doesn't include the Bun command line. Run bun instead.",
			exitCode: 70,
		});

		await expect(
			installJsPackages({ cwd: workspace.path(), packages: ["sample"], autoProvision: true }),
		).rejects.toThrow("Install bun on PATH and retry");
	});
});
