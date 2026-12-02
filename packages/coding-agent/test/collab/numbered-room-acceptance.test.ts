import { expect, test } from "bun:test";
import { resolve } from "node:path";

const repo = resolve(import.meta.dir, "../../../..");
const probe = resolve(repo, "scripts/install-tests/numbered-room.ts");

test("numbered rooms route live sessions and revoke closed numbers over the loopback protocol", async () => {
	const child = Bun.spawn([process.execPath, probe], {
		cwd: repo,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [exitCode, output, errors] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(exitCode, `${output}\n${errors}`).toBe(0);
}, 45_000);
