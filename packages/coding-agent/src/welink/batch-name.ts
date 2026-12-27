/** Only ordinary batch basenames are valid for FTPS commands and local cleanup. */
export function parseBatchName(name: string) {
	const match = /^omp_welink_[0-9]{13}_([1-9][0-9]*)_([1-9][0-9]*)\.zip$/.exec(name);
	if (!match) return;
	const [, first, last] = match;
	if (compareRecordIds(first, last) > 0) return;
	return { first, last };
}

/** Compare canonical positive decimal IDs without rounding. */
export function compareRecordIds(a: string, b: string): number {
	return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}
