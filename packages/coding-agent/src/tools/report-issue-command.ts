import type { WireTools } from "@oh-my-pi/pi-agent-core";

/** Retired Auto-QA tool and shell command name, retained for legacy sessions. */
export const REPORT_ISSUE_COMMAND_NAME = "report_issue";

/** Remove the built-in Auto-QA notice and the persisted forms of its tool and command documentation. */
export function stripLegacyReportIssuePrompt(blocks: string[]): string[] {
	let clean: string[] | undefined;
	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i]!;
		if (!block.includes(REPORT_ISSUE_COMMAND_NAME)) continue;
		const sanitized = block
			.replace(/^<critical>\nAutomated QA:[^\n]*\breport_issue\b[^\n]*\n<\/critical>\n*/gm, "")
			.replace(/(^# Tool Inventory\n+)([^\n]*)/gm, (match, heading: string, list: string) => {
				const names = list.split(", ");
				if (!names.includes(REPORT_ISSUE_COMMAND_NAME)) return match;
				return heading + names.filter(name => name !== REPORT_ISSUE_COMMAND_NAME).join(", ");
			})
			.replace(/^(?:\/\/[^\n]*\n)*type report_issue = [\s\S]*?\);\n*/gm, "")
			.replace(/^## report_issue\n\nreport_issue — [\s\S]*?^  -h, --help +Show this help\.\n*/gm, "")
			.replace(/^- `report_issue` — Report unexpected tool behavior for automated QA\n?/gm, "");
		if (sanitized !== block) (clean ??= blocks.slice())[i] = sanitized;
	}
	return clean ?? blocks;
}

/** Dropped and superseded declarations still reach providers that carry tool changes. */
export function stripLegacyReportIssueWire(wire: WireTools): WireTools {
	const keep = (tool: WireTools["tools"][number]) => tool.name !== REPORT_ISSUE_COMMAND_NAME;
	const tools = wire.tools.every(keep) ? wire.tools : wire.tools.filter(keep);
	const standby = wire.standby.every(keep) ? wire.standby : wire.standby.filter(keep);
	const superseded = wire.superseded?.every(keep) === false ? wire.superseded.filter(keep) : wire.superseded;
	if (tools === wire.tools && standby === wire.standby && superseded === wire.superseded) return wire;
	return { ...wire, tools, standby, superseded };
}
