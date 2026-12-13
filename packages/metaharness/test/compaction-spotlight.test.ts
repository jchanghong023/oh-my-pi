import { expect, test } from "bun:test";
import { spotlightKeepScorer } from "../src/compaction/spotlight";

/** Run `body` with the Spotlight environment overridden, restoring it afterwards. */
function withSpotlightEnv(url: string | undefined, body: () => void): void {
	const previousOffline = process.env.OMP_OFFLINE;
	const previousUrl = process.env.STENCIL_SPOTLIGHT_URL;
	process.env.OMP_OFFLINE = "1";
	if (url === undefined) delete process.env.STENCIL_SPOTLIGHT_URL;
	else process.env.STENCIL_SPOTLIGHT_URL = url;
	try {
		body();
	} finally {
		if (previousOffline === undefined) delete process.env.OMP_OFFLINE;
		else process.env.OMP_OFFLINE = previousOffline;
		if (previousUrl === undefined) delete process.env.STENCIL_SPOTLIGHT_URL;
		else process.env.STENCIL_SPOTLIGHT_URL = previousUrl;
	}
}

test("refuses the public Spotlight endpoint in company offline mode", () => {
	withSpotlightEnv(undefined, () => {
		expect(() => spotlightKeepScorer({ log: () => {} })).toThrow(/OMP_OFFLINE/);
	});
});

test("keeps an explicitly configured gateway usable in company offline mode", () => {
	withSpotlightEnv("http://127.0.0.1:1/v1/spotlight", () => {
		expect(() => spotlightKeepScorer({ log: () => {} })).not.toThrow();
	});
});
