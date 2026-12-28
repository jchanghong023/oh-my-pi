import * as fs from "node:fs/promises";
import * as path from "node:path";

const args = process.argv.slice(2);
const out = args[args.indexOf("-o") + 1];
const { NAPI_FIXTURE_ADDON: addon, NAPI_FIXTURE_NATIVE_DIR: native, NAPI_FIXTURE_MODE: mode } = Bun.env;
if (args[0] !== "build" || !addon || !native || !out || path.dirname(out) !== path.join(native, ".build")) {
	throw new Error("unexpected native compiler request");
}
if (mode === "compiler-failure") {
	console.log("fixture Cargo failure before addon emission");
	process.exit(41);
}
const dest = path.join(out, "pi_natives.win32-x64.node");
if (mode === "invalid-output") await Bun.write(dest, "PI_NATIVES_VERSION_STAMP:".padEnd(64, "\0"));
else if (mode === "success" || mode === "replacement-failure") await fs.copyFile(addon, dest);
else throw new Error("missing compiler outcome");
await Bun.write(path.join(out, "index.d.ts"), "export declare function __piNativesBuildVersion(): string;\n");
