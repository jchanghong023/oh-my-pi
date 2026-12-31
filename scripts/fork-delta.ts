import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import * as path from "node:path";

const args = process.argv.slice(2);
const command = ["sh", "scripts/fork-delta.sh", ...args];
if (process.platform === "win32") {
	if (args.length === 1 && args[0] === "--if-merge") {
		const head = execFileSync("git", ["rev-parse", "--git-path", "MERGE_HEAD"], { encoding: "utf8" }).trimEnd();
		if (!statSync(head, { throwIfNoEntry: false })) process.exit(0);
	}

	// Git for Windows exposes <root>/<runtime>/libexec/git-core even when only cmd/ is on PATH.
	const execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trimEnd();
	const bin = path.resolve(execPath, "../../../usr/bin");
	const gitShell = path.join(bin, "sh.exe");
	if (existsSync(gitShell)) {
		// Set the MSYS search path inside Git's shell, independent of Windows PATH/Path casing.
		command.unshift(gitShell, "-c", 'export PATH="/usr/bin:$PATH"; exec /usr/bin/sh "$@"');
	} else if (!Bun.which("sh")) {
		console.error(`fork:delta: Cannot find sh.exe in ${bin} or PATH.`);
		process.exit(1);
	}
}

const result = Bun.spawnSync(command, { stdio: ["inherit", "inherit", "inherit"] });
process.exit(result.exitCode);
