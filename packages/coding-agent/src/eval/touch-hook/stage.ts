/**
 * The staged touch hook directory: what Python, Node and Bun the agent runs writes is recorded as the
 * agent's edits ({@link ToolSession.recordFileChange}), like what the edit tools and the shell's
 * builtins write. The environment contract that puts it in place is `env.ts`.
 *
 * Python loads `sitecustomize.py`, which installs `_omp_pyhook.py` (CPython 3.8+ through audit hooks;
 * Python 2.7–3.7, PyPy and GraalPy through wrapped `open`/`os` functions). Node and Bun load
 * `_omp_preload.cjs`, which installs `_omp_touch.cjs` (wrapped `node:fs` and `Bun` writes). Hosts:
 *
 * - The embedded shell: `executeBash` gives runs whose filesystem reports file changes the hook's
 *   environment and the run's touch route, so any Python, Node or Bun in its process tree
 *   (`python3`, `uv run`, `bun x.ts`, `npm run`) can report changes to the run's `onFileChange`.
 * - The Python eval kernel runs with the hook, and the JS eval worker loads `_omp_touch.cjs` itself.
 *   Each cell has its own route ID (`PI_TOUCH_ID`); the programs a cell starts inherit it and the
 *   shared daemon endpoint (`PI_TOUCH_SOCK`).
 *
 * The files live under the agent's cache directory, not the OS temp directory: a long-lived program
 * keeps the preload path in its environment, and a temp sweeper must not delete it underneath.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveRuntimeCachePath } from "@oh-my-pi/pi-natives/offline-root";
import { getAgentCacheDir, hasFsCode, isCompanyOffline, isEnoent } from "@oh-my-pi/pi-utils";
import { withCacheFallback } from "@oh-my-pi/pi-utils/cache-fallback";
import { intranetFallbackPath } from "@oh-my-pi/pi-utils/dirs";
import { stageRunnerFiles } from "../runner-cache";
import PYHOOK from "./_omp_pyhook.py" with { type: "text" };
import PRELOAD from "./_omp_preload.cjs" with { type: "text" };
import TRACKER from "./_omp_touch.cjs" with { type: "text" };
import WORKER from "./_omp_touch_worker.cjs" with { type: "text" };
import SITECUSTOMIZE from "./sitecustomize.py" with { type: "text" };
import { TOUCH_PRELOAD, TOUCH_TRACKER, TOUCH_WORKER } from "./env";

const HOOK_FILES: Record<string, string> = {
	"sitecustomize.py": SITECUSTOMIZE,
	"_omp_pyhook.py": PYHOOK,
	[TOUCH_PRELOAD]: PRELOAD,
	[TOUCH_TRACKER]: TRACKER,
	[TOUCH_WORKER]: WORKER,
};

const HOOK_HASH = Bun.hash(JSON.stringify(HOOK_FILES)).toString(36);

/** The staged hook directory, for `touchHookEnv` and the JS eval worker; re-stages any file gone missing. */
export async function touchHookDir(): Promise<string> {
	return withCacheFallback(path.join(getAgentCacheDir(), "touch-hook", HOOK_HASH), stageHooks);
}

function unsafeHook(): never {
	throw Object.assign(new Error("Unsafe shared touch hook cache"), { code: "EACCES" });
}

function hasSharedScript(target: string): boolean {
	const stat = fs.lstatSync(target, { throwIfNoEntry: false });
	if (!stat) return false;
	if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.nlink !== 1 || (stat.mode & 0o022) !== 0) {
		unsafeHook();
	}
	return true;
}

async function stageHooks(dir: string): Promise<string> {
	if (/\s/.test(dir) && !(process.platform === "linux" && isCompanyOffline())) {
		return stageRunnerFiles("omp-touch-hook", HOOK_FILES);
	}
	const shared = intranetFallbackPath(dir) !== undefined;
	if (
		shared &&
		!resolveRuntimeCachePath(getAgentCacheDir(), path.join("touch-hook", HOOK_HASH), "", "private-write")
	) {
		unsafeHook();
	}
	for (const name in HOOK_FILES) {
		const target = path.join(dir, name);
		if (shared ? hasSharedScript(target) : fs.existsSync(target)) continue;
		await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
		// Write aside and rename: a concurrent call or starting program never sees a partial file.
		const staging = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
		try {
			if (shared) await fs.promises.writeFile(staging, HOOK_FILES[name], { flag: "wx", mode: 0o600 });
			else await Bun.write(staging, HOOK_FILES[name]);
			await fs.promises.rename(staging, target);
		} catch (error) {
			await fs.promises.rm(staging, { force: true });
			// Windows can refuse to replace an open file. Reuse it only if the concurrent
			// publisher left the complete expected script; the directory hash alone cannot prove that.
			if (process.platform !== "win32" || !hasFsCode(error, "EPERM")) throw error;
			const published = await fs.promises.readFile(target, "utf8").catch(readError => {
				if (!isEnoent(readError)) throw readError;
			});
			if (published !== HOOK_FILES[name]) throw error;
		}
	}
	return dir;
}
