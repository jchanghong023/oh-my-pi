import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { probeDaemon } from "../../packages/coding-agent/src/daemon/client";
import { checkDebugTarget } from "../../packages/coding-agent/src/debug/debug-request";

// This subprocess runs after all of this case's clients have closed. A plain probe cannot start or upgrade a daemon.
const dir = process.cwd();
if (
	process.env.OMP_DAEMON_TCP ||
	path.relative(path.join(dir, "daemon"), process.env.OMP_DAEMON_DIR ?? dir) !== "" ||
	!/^omp-e2e-[a-z0-9]+$/i.test(path.relative(os.tmpdir(), dir))
) {
	throw new Error("拒绝清理非本例的守护进程");
}
// A stale ready marker is removed only if its process identity no longer matches.
for (const name of await fs.readdir(dir)) {
	const match = /^(\d+)\.cli-pid$/.exec(name);
	if (match) await checkDebugTarget(Number(match[1]));
}
const client = await probeDaemon();
if (client) {
	try {
		await client.request({ op: "shutdown" });
	} finally {
		client.close();
	}
}
