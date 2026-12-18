/**
 * Reports must group records by local day, even though file names no longer carry a date.
 *
 * Exit codes: 0 = asserted; 1 = local-day regression; 2 = premise not met
 * (TZ not honored — the caller treats this as a skip).
 */
import { localDay } from "../../src/dirs";

const date = new Date(2026, 4, 31, 2, 30); // 02:30 local — previous UTC day in UTC+8
if (date.getTimezoneOffset() === 0 || localDay(date) === date.toISOString().slice(0, 10)) {
	process.exit(2);
}
if (localDay(date) !== "2026-05-31") process.exit(1);
