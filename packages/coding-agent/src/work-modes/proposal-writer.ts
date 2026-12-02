import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { isRecord, relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";
import { runOpenSpecCli } from "../spec-driven/openspec-cli";
import type { Tool, ToolSession } from "../tools";
import { ToolError } from "../tools/tool-errors";
import { resolveDocumentTarget, writeDocumentTarget } from "./document-files";

const parameters = type({ action: "'context' | 'list' | 'list_specs' | 'schemas'", "+": "reject" })
	.or({ action: "'status' | 'validate'", change: "string > 0", "+": "reject" })
	.or({ action: "'show_spec'", spec: "string > 0", "summary?": "boolean", "+": "reject" })
	.or({
		action: "'new_change'",
		target: type("string > 0").describe("New change directory under the OpenSpec context root's openspec/changes/"),
		"schema?": "string > 0",
		"+": "reject",
	})
	.or({ action: "'instructions'", change: "string > 0", artifact: "string > 0", "+": "reject" })
	.or({
		action: "'write'",
		change: "string > 0",
		artifact: "string > 0",
		target: type("string > 0").describe("Concrete output path from the artifact instructions"),
		body: type("string").describe("Exact artifact contents"),
		"+": "reject",
	});

const projectContext = type({ root: { path: "string" } });

const artifactOutput = type({
	changeDir: "string",
	resolvedOutputPath: "string",
	"skipped?": "boolean",
});

function instructionArgs(change: string, artifact: string): string[] {
	return ["instructions", "--change", change, "--json", "--", artifact];
}

async function resolveArtifactTarget(
	cwd: string,
	target: string,
	instructions: typeof artifactOutput.infer,
): Promise<string> {
	const { changeDir, resolvedOutputPath } = instructions;
	const output = relativePathWithinNormalizedRoot(changeDir, resolvedOutputPath);
	const relative = relativePathWithinNormalizedRoot(changeDir, path.resolve(cwd, target));
	const pattern = output && new Bun.Glob(output.split(path.sep).join("/"));
	if (!relative || !pattern || !pattern.match(relative.split(path.sep).join("/"))) {
		throw new ToolError(`Target is not an output of this OpenSpec artifact: ${target}`);
	}

	const changesDir = await fs.realpath(path.dirname(changeDir));
	const root = path.join(changesDir, path.basename(changeDir));
	const requested = path.join(root, relative);
	const file = await resolveDocumentTarget(changesDir, requested);
	if (path.relative(requested, file)) {
		throw new ToolError(`Target resolves to a different OpenSpec path: ${target}`);
	}
	return file;
}

export function createProposalWriter(session: ToolSession): Tool {
	return {
		name: "openspec_plan",
		label: "OpenSpec Plan",
		approval: { tier: "write", policy: "allow" },
		approvalRestrictionPaths(args) {
			if (isRecord(args) && typeof args.target === "string" && args.target) {
				return [path.resolve(session.cwd, args.target)];
			}
		},
		concurrency: "exclusive",
		description: "Run OpenSpec planning commands or write a declared artifact in the selected change.",
		parameters,
		async execute(_id, input, signal) {
			const params = parameters.assert(input);
			const cwd = session.cwd;
			const run = async (argv: string[]) => {
				const { exitCode, stdout, stderr } = await runOpenSpecCli(argv, { cwd, signal });
				if (exitCode !== 0) throw new ToolError(stdout.trim() || stderr.trim());
				return stdout.trim();
			};
			let text: string;
			switch (params.action) {
				case "context":
				case "list":
				case "schemas":
					text = await run([params.action, "--json"]);
					break;
				case "list_specs":
					text = await run(["list", "--specs", "--json"]);
					break;
				case "show_spec":
					text = await run([
						"show",
						"--type",
						"spec",
						"--no-interactive",
						...(params.summary ? ["--json", "--no-scenarios"] : []),
						"--",
						params.spec,
					]);
					break;
				case "status":
					text = await run(["status", "--change", params.change, "--json"]);
					break;
				case "validate":
					text = await run(["validate", "--type", "change", "--json", "--no-interactive", "--", params.change]);
					break;
				case "new_change": {
					const context = projectContext.assert(JSON.parse(await run(["context", "--json"])));
					const target = path.resolve(cwd, params.target);
					const changesDir = path.join(context.root.path, "openspec", "changes");
					if (path.relative(changesDir, path.dirname(target))) {
						throw new ToolError(`New change must be directly under ${changesDir}: ${params.target}`);
					}
					text = await run([
						"new",
						"change",
						"--json",
						...(params.schema ? ["--schema", params.schema] : []),
						"--",
						path.basename(target),
					]);
					break;
				}
				case "instructions":
					text = await run(instructionArgs(params.change, params.artifact));
					break;
				case "write": {
					await run(["context", "--json"]);
					const output = artifactOutput(JSON.parse(await run(instructionArgs(params.change, params.artifact))));
					if (output instanceof type.errors || output.skipped) {
						throw new ToolError(`OpenSpec does not declare a writable ${params.artifact} artifact.`);
					}
					const written = await resolveArtifactTarget(cwd, params.target, output);
					signal?.throwIfAborted();
					await writeDocumentTarget(written, params.body);
					const details = { written };
					return { content: [{ type: "text", text: JSON.stringify(details) }], details };
				}
			}
			return { content: [{ type: "text", text }] };
		},
	};
}
