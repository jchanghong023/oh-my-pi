import path from "node:path";

/** Whether a candidate path is the root itself or one of its descendants. */
export function isInside(root: string, candidate: string): boolean {
	const relative = path.relative(root, candidate);
	return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

/** Whether a repo-relative (POSIX) path is inside the generated `openwiki/` tree. */
export function isOpenWikiPath(value: string): boolean {
	return value === "openwiki" || value.startsWith("openwiki/");
}

/**
 * Orders strings by UTF-16 code unit. Sorting must match the upstream
 * fingerprint order exactly, so do not switch to `localeCompare` here.
 */
export function compareStrings(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}
