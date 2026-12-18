import { promises as fs } from "node:fs";
import * as path from "node:path";

const root = process.env.OMP_CONFIG_ROOT!;
const mkdir = fs.mkdir;
const target = path.join(root, "profiles", "stalled", "agent", "sessions");

// Stall the session-volume check before the corresponding error log can be opened.
fs.mkdir = (async (...args: Parameters<typeof mkdir>) => {
	if (args[0] === target) {
		await fs.writeFile(path.join(root, "storage-stalled"), "");
		return Promise.withResolvers<never>().promise;
	}
	return mkdir(...args);
}) as typeof mkdir;
