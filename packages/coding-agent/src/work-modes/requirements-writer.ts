import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isRecord, relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import type { ToolSession } from "../tools/registry";
import { ToolError } from "../tools/tool-errors";
import { resolveDocumentTarget, writeDocumentTarget } from "./document-files";

const REQUIREMENT_FILE = "requirement.md";
const parameters = type({
	target: type("string > 0").describe(
		"User-selected path to requirement.md in the current project's docs/requirements/ or a descendant; relative or absolute",
	),
	body: type("string > 0")
		.narrow(body => body.isWellFormed())
		.describe("Exact Markdown body to save as UTF-8"),
	"+": "reject",
});

function resolveRequirementPath(launchCwd: string, root: string, target: string): string {
	const parts = target.split(process.platform === "win32" ? /[/\\]/u : "/");
	if (parts.at(-1) !== REQUIREMENT_FILE || parts.includes("..")) {
		throw new ToolError(`Choose a safe ${REQUIREMENT_FILE} path within the current workspace.`);
	}
	const local = path.isAbsolute(target) ? relativePathWithinNormalizedRoot(launchCwd, target) : target;
	const resolved = local === null ? target : path.resolve(root, local);
	if (relativePathWithinNormalizedRoot(path.join(root, "docs", "requirements"), resolved) === null) {
		throw new ToolError(`The requirements target is outside the current project's docs/requirements/: ${target}`);
	}
	return resolved;
}

export function createRequirementWriter(session: ToolSession): AgentTool<typeof parameters, { path: string }> {
	return {
		name: "requirement_write",
		label: "Save Requirements",
		description:
			"Save the exact Markdown body to the user-selected requirement.md under the current project's docs/requirements/, creating missing directories as needed.",
		// Draft consent belongs in the conversation; configured folder restrictions still apply.
		approval: { tier: "write", policy: "allow" },
		approvalRestrictionPaths(args) {
			if (isRecord(args) && typeof args.target === "string" && args.target) {
				return [path.resolve(session.cwd, args.target)];
			}
		},
		concurrency: "exclusive",
		strict: true,
		parameters,
		async execute(_id, input, signal) {
			signal?.throwIfAborted();
			const { target, body } = parameters.assert(input);
			const cwd = path.resolve(session.cwd);
			const root = await fs.realpath(cwd);
			const requested = resolveRequirementPath(cwd, root, target);
			const canonicalTarget = await resolveDocumentTarget(root, requested);
			if (
				path.basename(canonicalTarget) !== REQUIREMENT_FILE ||
				relativePathWithinNormalizedRoot(path.join(root, "docs", "requirements"), canonicalTarget) === null
			) {
				throw new ToolError(
					`The requirements target must resolve to ${REQUIREMENT_FILE} under docs/requirements/.`,
				);
			}
			signal?.throwIfAborted();
			await writeDocumentTarget(canonicalTarget, body);
			return {
				content: [{ type: "text", text: `Saved requirements at ${canonicalTarget}` }],
				details: { path: canonicalTarget },
			};
		},
	};
}
