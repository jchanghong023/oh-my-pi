import * as fs from "node:fs/promises";
import * as path from "node:path";
import { relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { ToolError } from "../tools/tool-errors";
import { writeFileAtomically } from "../utils/atomic-file";

/** Resolve each existing component before accepting a path with missing parents. */
export async function resolveDocumentTarget(root: string, target: string): Promise<string> {
	const rootPath = path.resolve(root);
	const canonicalRoot = await fs.realpath(rootPath);
	if (!(await fs.stat(canonicalRoot)).isDirectory()) {
		throw new ToolError(`Document root must be a directory: ${root}`);
	}
	const requested = path.resolve(rootPath, target);
	const relative =
		relativePathWithinNormalizedRoot(rootPath, requested) ??
		relativePathWithinNormalizedRoot(canonicalRoot, requested);
	if (relative === null) throw new ToolError(`Document path is outside its allowed directory: ${target}`);
	if (!relative) throw new ToolError(`Expected a document file, not a directory: ${target}`);

	const parts = relative.split(path.sep);
	if (/\p{Cc}/u.test(relative) || (process.platform === "win32" && parts.some(part => /:|[. ]$/u.test(part)))) {
		throw new ToolError(`Unsafe document path: ${target}`);
	}
	let current = canonicalRoot;
	for (let index = 0; index < parts.length; index++) {
		const next = path.join(current, parts[index]);
		const final = index === parts.length - 1;
		const entry = await fs.lstat(next).catch(error => {
			if (!isEnoent(error)) throw error;
		});
		if (!entry) return path.join(next, ...parts.slice(index + 1));
		if (final ? !entry.isFile() : !entry.isDirectory() && !entry.isSymbolicLink()) {
			throw new ToolError(`Unsafe document path: ${next}`);
		}

		current = await fs.realpath(next);
		if (relativePathWithinNormalizedRoot(canonicalRoot, current) === null) {
			throw new ToolError(`Document path resolves outside its allowed directory: ${target}`);
		}
		if (!final && entry.isSymbolicLink() && !(await fs.stat(current)).isDirectory()) {
			throw new ToolError(`Expected a document parent directory: ${next}`);
		}
	}
	return current;
}

export async function writeDocumentTarget(target: string, body: string): Promise<void> {
	await fs.mkdir(path.dirname(target), { recursive: true });
	await writeFileAtomically(target, body);
}
