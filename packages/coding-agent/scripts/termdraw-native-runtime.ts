import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { offlineFromEnv, resolveNativeAddonCacheDir } from "../../natives/native/offline-root.js";
import { writeFileAtomically } from "../src/utils/atomic-file";

interface EmbeddedTermDrawNative {
	filename: string;
	hash: string;
	size: number;
}

/** The standalone Linux build calls this from OpenTUI's lazy module load. */
export async function resolveTermDrawNativePath(
	assetPath: string,
	importerDir: string,
	file: EmbeddedTermDrawNative,
): Promise<string> {
	if (!offlineFromEnv()) return assetPath;

	// A build's bytes are published only at its own hash path. On a cache hit,
	// the complete file is already there; don't read the embedded library again.
	const directory = path.join(resolveNativeAddonCacheDir(), "termdraw", `embedded-${file.hash}`);
	const target = path.join(directory, file.filename);
	const cached = statSync(target, { throwIfNoEntry: false });
	if (cached?.isFile() && cached.size === file.size) return target;

	const bytes = await Bun.file(path.resolve(importerDir, assetPath)).bytes();
	if (bytes.length !== file.size) {
		throw new Error(`Embedded OpenTUI library size mismatch: expected ${file.size}, got ${bytes.length}.`);
	}
	await mkdir(directory, { recursive: true, mode: 0o700 });
	await writeFileAtomically(target, bytes, 0o700);
	return target;
}
