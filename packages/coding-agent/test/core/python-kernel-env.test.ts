import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	enumerateEvalPythonRuntimes,
	enumeratePythonRuntimes,
	filterEnv,
	resolveExplicitPythonRuntime,
	resolvePythonRuntime,
} from "@oh-my-pi/pi-coding-agent/eval/py/runtime";
import * as piUtils from "@oh-my-pi/pi-utils";

describe("Python gateway environment filtering", () => {
	it("filters sensitive and unknown variables from shell env", () => {
		const env: Record<string, string | undefined> = {
			PATH: "/bin",
			HOME: "/home/test",
			OPENAI_API_KEY: "secret",
			ANTHROPIC_API_KEY: "also-secret",
			UNSAFE_TOKEN: "nope",
			PI_CUSTOM: "1",
			LC_ALL: "en_US.UTF-8",
			LD_LIBRARY_PATH: "/opt/conda/lib",
		};

		const filtered = filterEnv(env);

		expect(filtered.PATH).toBe("/bin");
		expect(filtered.HOME).toBe("/home/test");
		expect(filtered.PI_CUSTOM).toBe("1");
		expect(filtered.LC_ALL).toBe("en_US.UTF-8");
		expect(filtered.LD_LIBRARY_PATH).toBe("/opt/conda/lib");
		expect(filtered.OPENAI_API_KEY).toBeUndefined();
		expect(filtered.ANTHROPIC_API_KEY).toBeUndefined();
		expect(filtered.UNSAFE_TOKEN).toBeUndefined();
	});

	it("preserves XDG and LC prefixed variables", () => {
		const env: Record<string, string | undefined> = {
			XDG_CONFIG_HOME: "/home/test/.config",
			XDG_RUNTIME_DIR: "/run/user/1000",
			LC_CTYPE: "UTF-8",
			LC_MESSAGES: "en_US.UTF-8",
		};

		const filtered = filterEnv(env);

		expect(filtered.XDG_CONFIG_HOME).toBe("/home/test/.config");
		expect(filtered.XDG_RUNTIME_DIR).toBe("/run/user/1000");
		expect(filtered.LC_CTYPE).toBe("UTF-8");
		expect(filtered.LC_MESSAGES).toBe("en_US.UTF-8");
	});
});

describe("enumeratePythonRuntimes", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	const managedDir = path.join(path.sep, "fake", ".omp", "python-env");
	const managedBin = path.join(managedDir, process.platform === "win32" ? "Scripts" : "bin");
	const managedPy = path.join(managedBin, process.platform === "win32" ? "python.exe" : "python");
	const systemPy = path.join(path.sep, "usr", "bin", "python3");

	it("enumerates the managed env AND the system interpreter so a broken managed env can fall through", () => {
		vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
		vi.spyOn(piUtils, "$whichAll").mockImplementation(bin => (bin === "python" ? [systemPy] : []));
		// Only the managed interpreter physically exists; no project/active venv.
		vi.spyOn(fs, "existsSync").mockImplementation(candidate => candidate === managedPy);

		const runtimes = enumeratePythonRuntimes(path.join(path.sep, "work"), {
			PATH: path.join(path.sep, "usr", "bin"),
		});

		expect(runtimes.map(r => r.pythonPath)).toEqual([managedPy, systemPy]);

		const [managed, system] = runtimes;
		expect(managed.venvPath).toBe(managedDir);
		expect(managed.env.VIRTUAL_ENV).toBe(managedDir);
		expect(managed.env.PATH).toBe(`${managedBin}${path.delimiter}${path.join(path.sep, "usr", "bin")}`);

		// The system candidate must not inherit the managed env's VIRTUAL_ENV/PATH mutation.
		expect(system.venvPath).toBeUndefined();
		expect(system.env.VIRTUAL_ENV).toBeUndefined();
		expect(system.env.PATH).toBe(path.join(path.sep, "usr", "bin"));
	});

	it("falls back to the system interpreter when no managed env or venv exists", () => {
		vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
		vi.spyOn(piUtils, "$whichAll").mockImplementation(bin => (bin === "python" ? [systemPy] : []));
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtimes = enumeratePythonRuntimes(path.join(path.sep, "work"), {
			PATH: path.join(path.sep, "usr", "bin"),
		});

		expect(runtimes.map(r => r.pythonPath)).toEqual([systemPy]);
		expect(resolvePythonRuntime(path.join(path.sep, "work"), {}).pythonPath).toBe(systemPy);
	});

	it("enumerates every python3, then python, on PATH so a broken first shim cannot hide a working interpreter", () => {
		const shimDir = path.join(path.sep, "home", "u", ".local", "share", "mise", "shims");
		const shimPy = path.join(shimDir, "python");
		const shimPy3 = path.join(shimDir, "python3");
		const brewPy3 = path.join(path.sep, "opt", "homebrew", "bin", "python3");
		vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
		vi.spyOn(piUtils, "$whichAll").mockImplementation(bin =>
			bin === "python" ? [shimPy] : bin === "python3" ? [shimPy3, brewPy3, systemPy] : [],
		);
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtimes = enumeratePythonRuntimes(path.join(path.sep, "work"), {});

		expect(runtimes.map(r => r.pythonPath)).toEqual([shimPy3, brewPy3, systemPy, shimPy]);
	});

	it.skipIf(process.platform !== "win32")("skips Microsoft Store Python aliases on PATH", () => {
		const storePy = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe";
		const storePyExe = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe";
		const realPy = "C:\\Python313\\python.exe";
		vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
		vi.spyOn(piUtils, "$whichAll").mockImplementation(bin =>
			bin === "python3" ? [storePy] : bin === "python" ? [storePyExe, realPy] : [],
		);
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtimes = enumeratePythonRuntimes("C:\\work", {});

		expect(runtimes.map(r => r.pythonPath)).toEqual([realPy]);
	});

	it("resolves an explicit interpreter without falling through to discovery", () => {
		vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
		vi.spyOn(piUtils, "$whichAll").mockImplementation(bin => (bin === "python" ? [systemPy] : []));
		vi.spyOn(fs, "existsSync").mockReturnValue(false);
		const explicitPy = path.join(path.sep, "custom", "python3.13");

		const runtime = resolveExplicitPythonRuntime(explicitPy, path.join(path.sep, "work"), {
			PATH: path.join(path.sep, "usr", "bin"),
		});

		expect(runtime.pythonPath).toBe(explicitPy);
		expect(runtime.venvPath).toBeUndefined();
		expect(runtime.env.PATH).toBe(path.join(path.sep, "usr", "bin"));
	});

	it("sets venv env vars for an explicit interpreter inside a virtualenv", () => {
		const venvDir = path.join(path.sep, "work", ".venv");
		const binDir = path.join(venvDir, process.platform === "win32" ? "Scripts" : "bin");
		const explicitPy = path.join(binDir, process.platform === "win32" ? "python.exe" : "python");
		vi.spyOn(fs, "existsSync").mockImplementation(candidate => candidate === path.join(venvDir, "pyvenv.cfg"));

		const runtime = resolveExplicitPythonRuntime(explicitPy, path.join(path.sep, "work"), {
			PATH: path.join(path.sep, "usr", "bin"),
		});

		expect(runtime.venvPath).toBe(venvDir);
		expect(runtime.env.VIRTUAL_ENV).toBe(venvDir);
		expect(runtime.env.PATH).toBe(`${binDir}${path.delimiter}${path.join(path.sep, "usr", "bin")}`);
	});

	it("expands a home-relative explicit interpreter instead of resolving against cwd", () => {
		const home = path.join(path.sep, "home", "tester");
		vi.spyOn(os, "homedir").mockReturnValue(home);
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtime = resolveExplicitPythonRuntime("~/venvs/py/bin/python", path.join(path.sep, "work"), {});

		expect(runtime.pythonPath).toBe(path.join(home, "venvs", "py", "bin", "python"));
	});

	it("resolves a relative explicit interpreter against cwd", () => {
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		const runtime = resolveExplicitPythonRuntime(
			path.join(".venv", "bin", "python"),
			path.join(path.sep, "work"),
			{},
		);

		expect(runtime.pythonPath).toBe(path.join(path.sep, "work", ".venv", "bin", "python"));
	});

	it("throws from resolvePythonRuntime when no interpreter can be found", () => {
		vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
		vi.spyOn(piUtils, "$whichAll").mockReturnValue([]);
		vi.spyOn(fs, "existsSync").mockReturnValue(false);

		expect(enumeratePythonRuntimes(path.join(path.sep, "work"), {})).toEqual([]);
		expect(() => resolvePythonRuntime(path.join(path.sep, "work"), {})).toThrow("Python executable not found");
	});
});

describe("enumerateEvalPythonRuntimes company-offline ordering", () => {
	const originalOffline = process.env.OMP_OFFLINE;
	afterEach(() => {
		vi.restoreAllMocks();
		if (originalOffline === undefined) delete process.env.OMP_OFFLINE;
		else process.env.OMP_OFFLINE = originalOffline;
	});

	const companyPy = "/software/public/python/3.11.4/bin/python3.11";

	it("cleans automatic fallbacks while the preset leads and venvs keep their env", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { ...platformDescriptor, value: "linux" });
		process.env.OMP_OFFLINE = "1";
		try {
			const workDir = path.join(path.sep, "work");
			const venvDir = path.join(workDir, ".venv");
			const venvBin = path.join(venvDir, "bin");
			const venvPy = path.join(venvBin, "python");
			const managedDir = path.join(path.sep, "home", "u", ".omp", "python-env");
			const managedBin = path.join(managedDir, "bin");
			const managedPy = path.join(managedBin, "python");
			const systemPy = path.join(path.sep, "usr", "bin", "python3");
			vi.spyOn(piUtils, "getPythonEnvDir").mockReturnValue(managedDir);
			vi.spyOn(piUtils, "$whichAll").mockImplementation(bin =>
				bin === "python3" || bin === "python" ? [systemPy] : [],
			);
			vi.spyOn(fs, "existsSync").mockImplementation(
				candidate => candidate === venvPy || candidate === managedPy || candidate === companyPy,
			);

			const baseEnv = {
				PATH: path.join(path.sep, "usr", "bin"),
				VIRTUAL_ENV: venvDir,
				CONDA_PREFIX: "/opt/conda",
				CONDA_DEFAULT_ENV: "base",
				PYTHONPATH: "/stale/py",
				PYTHONHOME: "/stale/home",
			};
			const runtimes = enumerateEvalPythonRuntimes(workDir, baseEnv);

			expect(runtimes.map(runtime => runtime.pythonPath)).toEqual([companyPy, venvPy, managedPy, systemPy]);
			const [preset, venv, managed, system] = runtimes;
			// The preset and PATH fallbacks lose the unrelated venv's dirty env.
			for (const cleaned of [preset, system]) {
				expect(cleaned.env.VIRTUAL_ENV).toBeUndefined();
				expect(cleaned.env.CONDA_PREFIX).toBeUndefined();
				expect(cleaned.env.CONDA_DEFAULT_ENV).toBeUndefined();
				expect(cleaned.env.PYTHONPATH).toBeUndefined();
				expect(cleaned.env.PYTHONHOME).toBeUndefined();
				expect(cleaned.env.PATH).toBe(baseEnv.PATH);
			}
			// The automatically managed env is a fallback too: it starts from the
			// clean env and keeps only its own activation.
			expect(managed.venvPath).toBe(managedDir);
			expect(managed.env.VIRTUAL_ENV).toBe(managedDir);
			expect(managed.env.CONDA_PREFIX).toBeUndefined();
			expect(managed.env.CONDA_DEFAULT_ENV).toBeUndefined();
			expect(managed.env.PYTHONPATH).toBeUndefined();
			expect(managed.env.PYTHONHOME).toBeUndefined();
			expect(managed.env.PATH).toBe(`${managedBin}${path.delimiter}${baseEnv.PATH}`);
			// The detected venv keeps its activation environment.
			expect(venv.venvPath).toBe(venvDir);
			expect(venv.env.VIRTUAL_ENV).toBe(venvDir);
			expect(venv.env.PYTHONPATH).toBe("/stale/py");
			expect(venv.env.PATH).toBe(`${venvBin}${path.delimiter}${baseEnv.PATH}`);
		} finally {
			if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
		}
	});
});
