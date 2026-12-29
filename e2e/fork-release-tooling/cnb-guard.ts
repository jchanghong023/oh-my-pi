import os from "node:os";
import * as path from "node:path";

// Run the coordinator and both host build entries, isolating all external tools.
const sandbox = Bun.env.RELEASE_SANDBOX;
if (!sandbox) throw new Error("CNB fixture requires a release sandbox");
const user = os.userInfo();
Object.defineProperty(os, "userInfo", { value: () => ({ ...user, homedir: sandbox }) });
const linux = Bun.env.RELEASE_WSL_BUILD === "1";
if (linux) Object.defineProperty(process, "platform", { value: "linux" });
const bin = path.join(sandbox, "bin");
const stub = path.join(import.meta.dir, "cnb-peer.ts");
const spawn = Bun.spawn.bind(Bun);
const permitted = ["cnb.cmd", "node.exe", "curl.exe", "wsl.exe"];
Object.defineProperty(Bun, "which", {
	value(name: string) {
		return permitted.includes(name) ? path.join(bin, name) : null;
	},
});
Object.defineProperty(Bun, "spawn", {
	value(
		command: string[],
		options: Bun.SpawnOptions.BaseOptions<
			Bun.SpawnOptions.Writable,
			Bun.SpawnOptions.Readable,
			Bun.SpawnOptions.Readable
		>,
	) {
		const [exe, ...args] = command;
		const name = path.basename(exe ?? "").toLowerCase();
		let role: string;
		if (exe === "git") role = "git";
		else if (exe === process.execPath && args[0] === "scripts/cnb-build.ts") {
			return spawn([exe, "--no-install", "--preload", import.meta.path, ...args], options);
		} else if (
			exe === process.execPath &&
			[
				"install",
				"scripts/build-release-native.ts",
				"scripts/ci-release-build-binaries.ts",
				"scripts/pack-sdk.ts",
			].includes(args[0] ?? "")
		) {
			role = linux ? "linux-tool" : "windows-tool";
		} else if (exe && permitted.includes(name) && exe === path.join(bin, name)) role = name;
		else throw new Error("Unexpected subprocess blocked by CNB fixture");
		return spawn([process.execPath, "--no-install", stub, role, ...args], options);
	},
});
Object.defineProperty(Bun, "spawnSync", {
	value() {
		throw new Error("Unexpected synchronous subprocess blocked by CNB fixture");
	},
});
const denyNetwork = () => {
	throw new Error("Network access blocked by CNB fixture");
};
globalThis.fetch = Object.assign(denyNetwork, { preconnect: denyNetwork });
