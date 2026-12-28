import { syncBuiltinESMExports } from "node:module";

// The shared builder resolves paths relative to its source modules, even when
// cwd is isolated. Dry runs need no writes, builds, or external commands.
const blocked = () => {
	throw new Error("Dry-run fixture blocked a build side effect");
};
Object.assign(process.getBuiltinModule("node:fs/promises"), {
	mkdir: blocked,
	writeFile: blocked,
	copyFile: blocked,
	rm: blocked,
});
syncBuiltinESMExports();
for (const name of ["write", "build", "spawn", "spawnSync"]) Object.defineProperty(Bun, name, { value: blocked });
globalThis.fetch = Object.assign(blocked, { preconnect: blocked });
