import { expect, it } from "bun:test";
import * as path from "node:path";
import { runBun } from "./helpers/Ucodingagen30";

const repoRoot = path.resolve(import.meta.dir, "../../..");
const cliEntry = path.join(repoRoot, "packages/coding-agent/src/cli.ts");
const vendorLicenses = [
	"vendor/openwiki/LICENSE",
	"vendor/openwiki/assets/visualizer/NOTICE.txt",
	"vendor/openwiki/assets/visualizer/licenses/force-graph.LICENSE.txt",
	"vendor/openwiki/assets/visualizer/licenses/marked.LICENSE.txt",
	"vendor/openwiki/assets/visualizer/licenses/dompurify.LICENSE.txt",
	"vendor/openwiki/assets/visualizer/licenses/dompurify.LICENSE-MPL.txt",
	"vendor/openwiki/assets/visualizer/licenses/mermaid.LICENSE.txt",
	"vendor/openwiki/assets/visualizer/licenses/inter.OFL.txt",
];

it("prints the OMP license with CLI, OpenWiki and native notices on the exact top-level flag path", async () => {
	const [{ exitCode, stdout, stderr }, license, cliNotices, nativesNotices, ...vendorTexts] = await Promise.all([
		runBun([cliEntry, "--license"], repoRoot),
		Bun.file(path.join(repoRoot, "packages/coding-agent/LICENSE")).text(),
		Bun.file(path.join(repoRoot, "packages/coding-agent/THIRD-PARTY-NOTICES.txt")).text(),
		Bun.file(path.join(repoRoot, "packages/natives/THIRD-PARTY-NOTICES.txt")).text(),
		...vendorLicenses.map(relativePath =>
			Bun.file(path.join(repoRoot, "packages/coding-agent/src", relativePath)).text(),
		),
	]);

	expect(exitCode).toBe(0);
	expect(stderr).toBe("");
	const header = "OMP License and Third-Party Notices\n\n";
	expect(stdout.startsWith(header)).toBe(true);
	const at = (text: string) => stdout.indexOf(text.trimEnd());
	const licenseAt = at(license);
	const cliAt = at(cliNotices);
	const nativesAt = at(nativesNotices);
	expect(licenseAt).toBe(header.length);
	expect(cliAt).toBeGreaterThan(licenseAt);
	expect(nativesAt).toBeGreaterThan(cliAt);
	for (const text of vendorTexts) {
		const vendorAt = at(text.replace(/[ \t]+$/gm, ""));
		expect(vendorAt).toBeGreaterThan(cliAt);
		expect(vendorAt).toBeLessThan(nativesAt);
	}
	expect(stdout).toContain("MPL-2.0 OR Apache-2.0");
	expect(stdout).toContain("Mozilla Public License Version 2.0");
	expect(stdout).toContain("Apache License");
	expect(stdout.endsWith(`${nativesNotices.trimEnd()}\n`)).toBe(true);
});
