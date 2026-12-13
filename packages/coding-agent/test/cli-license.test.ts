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
		...vendorLicenses.map(relativePath => Bun.file(path.join(repoRoot, relativePath)).text()),
	]);

	expect(exitCode).toBe(0);
	expect(stderr).toBe("");
	const sections = [license, cliNotices, nativesNotices].map(text => text.trimEnd());
	expect(stdout).toBe(`OMP License and Third-Party Notices\n\n${sections.join("\n\n")}\n`);
	// The shipped CLI notices embed the vendored OpenWiki materials they cite.
	for (const text of vendorTexts) expect(cliNotices).toContain(text.replace(/[ \t]+$/gm, ""));
});
