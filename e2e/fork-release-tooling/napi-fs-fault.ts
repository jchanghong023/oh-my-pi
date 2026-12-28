import * as fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";

if (Bun.env.NAPI_FIXTURE_MODE === "replacement-failure" && Bun.env.NAPI_FIXTURE_NATIVE_DIR) {
	const destination = path.join(Bun.env.NAPI_FIXTURE_NATIVE_DIR, "pi_natives.win32-x64.node");
	const rename = fs.rename;
	let aside: string | undefined;
	// Emulate Windows making the old image unreplaceable, then refusing any
	// rename back into the canonical path. Moving aside is a real disk operation.
	const fault: typeof fs.rename = async (from, to) => {
		if (from === destination && typeof to === "string" && to.startsWith(`${destination}.old.`)) {
			await rename(from, to);
			aside = to;
			return;
		}
		if (to === destination) {
			if (!aside) throw Object.assign(new Error("fixture Windows mapped addon"), { code: "EBUSY" });
			throw new Error(from === aside ? "fixture rollback denied" : "fixture replacement denied");
		}
		await rename(from, to);
	};
	Object.assign(process.getBuiltinModule("node:fs/promises"), { rename: fault });
	syncBuiltinESMExports();
}
