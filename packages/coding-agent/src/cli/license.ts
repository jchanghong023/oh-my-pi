import nativesNotices from "@oh-my-pi/pi-natives/THIRD-PARTY-NOTICES.txt" with { type: "text" };
import license from "../../LICENSE" with { type: "text" };
import cliNotices from "../../THIRD-PARTY-NOTICES.txt" with { type: "text" };
import openwikiLicense from "../../../../vendor/openwiki/LICENSE" with { type: "text" };
import visualizerNotices from "../../../../vendor/openwiki/assets/visualizer/NOTICE.txt" with { type: "text" };
import forceGraphLicense from "../../../../vendor/openwiki/assets/visualizer/licenses/force-graph.LICENSE.txt" with { type: "text" };
import markedLicense from "../../../../vendor/openwiki/assets/visualizer/licenses/marked.LICENSE.txt" with { type: "text" };
import dompurifyApacheLicense from "../../../../vendor/openwiki/assets/visualizer/licenses/dompurify.LICENSE.txt" with { type: "text" };
import dompurifyMplLicense from "../../../../vendor/openwiki/assets/visualizer/licenses/dompurify.LICENSE-MPL.txt" with { type: "text" };
import mermaidLicense from "../../../../vendor/openwiki/assets/visualizer/licenses/mermaid.LICENSE.txt" with { type: "text" };
import interLicense from "../../../../vendor/openwiki/assets/visualizer/licenses/inter.OFL.txt" with { type: "text" };

const OPENWIKI_LICENSE_MATERIALS = [
	["vendor/openwiki/LICENSE", openwikiLicense],
	["vendor/openwiki/assets/visualizer/NOTICE.txt", visualizerNotices],
	["vendor/openwiki/assets/visualizer/licenses/force-graph.LICENSE.txt", forceGraphLicense],
	["vendor/openwiki/assets/visualizer/licenses/marked.LICENSE.txt", markedLicense],
	["vendor/openwiki/assets/visualizer/licenses/dompurify.LICENSE.txt", dompurifyApacheLicense],
	["vendor/openwiki/assets/visualizer/licenses/dompurify.LICENSE-MPL.txt", dompurifyMplLicense],
	["vendor/openwiki/assets/visualizer/licenses/mermaid.LICENSE.txt", mermaidLicense],
	["vendor/openwiki/assets/visualizer/licenses/inter.OFL.txt", interLicense],
] as const;

/**
 * `omp --license` output: the OMP license, the CLI and native notices, and the
 * exact vendored OpenWiki license materials those notices cite. Text imports are
 * inlined by the normal Bun build, so the compiled CLI needs no sidecar files.
 */
export function formatLicenseOutput(): string {
	const openwiki = OPENWIKI_LICENSE_MATERIALS.map(
		([relativePath, text]) => `${relativePath}\n${"-".repeat(relativePath.length)}\n\n${text.trimEnd()}\n`,
	).join("\n");
	const sections = [
		license,
		cliNotices,
		`OPENWIKI LICENSE MATERIALS\n===========================\n\n${openwiki.trimEnd()}`,
		nativesNotices,
	].map(text => text.trimEnd());
	return `OMP License and Third-Party Notices\n\n${sections.join("\n\n")}\n`;
}
