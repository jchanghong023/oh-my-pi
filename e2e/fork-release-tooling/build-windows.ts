import * as path from "node:path";
import { compileCodingAgent } from "../../packages/coding-agent/scripts/compile-binary";

// Use the release compiler without replacing the developer's installed CLI or dist directory.
const repoRoot = path.resolve(import.meta.dir, "../..");
await compileCodingAgent({
	repoRoot,
	entrypoint: path.join(repoRoot, "packages/coding-agent/src/cli.ts"),
	outfile: process.argv[2],
	native: { platform: "win32", arch: "x64" },
	target: "bun-windows-x64",
	aot: true,
	minifyIdentifiers: true,
});
