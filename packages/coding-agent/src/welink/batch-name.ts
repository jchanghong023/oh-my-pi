/** Only ordinary batch basenames are valid for FTPS commands and local cleanup. */
export function parseBatchName(name: string) {
	const match = /^omp_welink_[0-9]{13}_([1-9][0-9]*)_([1-9][0-9]*)\.zip$/.exec(name);
	if (!match) return;
	const first = Number(match[1]);
	const last = Number(match[2]);
	if (!Number.isSafeInteger(last) || first > last) return;
	return { first, last };
}
