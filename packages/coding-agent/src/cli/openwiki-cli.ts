import { randomUUID } from "node:crypto";
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEexist, postmortem } from "@oh-my-pi/pi-utils";
import { updateOpenWikiAgentInstructions } from "../openwiki/agents-instructions";
import { configureOpenWikiHome } from "../openwiki/home";
import type * as OpenWikiModel from "../openwiki/model";
import type * as OpenWikiModelSelection from "../openwiki/model-selection";
import type * as OpenWikiResources from "../openwiki/resources";
import type * as OpenWikiVisualAssets from "../openwiki/visual-assets";
import { loadOpenWikiVendor } from "../openwiki/vendor-loader";
import { OPENWIKI_VALUE_FLAGS } from "./flag-tables";

const HELP = `Usage: omp openwiki <command> [options]

  code --init [message]       Generate a repository wiki
  code --update [message]     Update a repository wiki
  visualize [path] [--port <port>] [--no-open]
  visualize [path] --export <directory>

Repository options: --language <locale> (default: zh-CN), --modelId <model> (or --model-id),
  --planner-model <model>, --dry-run, --print, --debug, --telemetry-file <path>. The code word may be omitted.
  --planner-model overrides only the planner; page agents use --modelId or the default role.
  Without explicit model selectors, the planner uses the plan role, falling back to default only if unconfigured.
  --dry-run previews both model selections and candidate paths without model calls or Wiki writes.
  The model determines the actual Wiki pages during generation.
Page concurrency: set OPENWIKI_PAGE_CONCURRENCY to 1–8 (default: 1) before generation or updates.
`;

const UNSUPPORTED = new Set([
	"personal",
	"search",
	"read",
	"ingest",
	"cron",
	"integrations",
	"mcp",
	"auth",
	"ngrok",
	"connector",
	"connectors",
	"install",
	"chat",
	"link",
	"workspace",
]);

/** OpenWiki's parser validates against its own model list. OMP selectors must bypass it. */
function extractModelAndDebug(argv: string[]): {
	argv: string[];
	model?: string;
	plannerModel?: string;
	debug: boolean;
	dryRun: boolean;
} {
	const result: string[] = [];
	let model: string | undefined;
	let plannerModel: string | undefined;
	let debug = false;
	let dryRun = false;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") {
			for (; i < argv.length; i++) result.push(argv[i]);
			break;
		}
		const equals = arg.indexOf("=");
		const option = equals < 0 ? arg : arg.slice(0, equals);
		if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--debug") {
			debug = true;
		} else if (option === "--modelId" || option === "--model-id" || option === "--planner-model") {
			const value = equals < 0 ? argv[++i] : arg.slice(equals + 1);
			if (!value || value.startsWith("-")) throw new Error(`${option} requires a model ID.`);
			if (option === "--planner-model") plannerModel = value;
			else model = value;
		} else {
			result.push(arg);
			if (OPENWIKI_VALUE_FLAGS.has(arg)) {
				const next = argv[i + 1];
				// Let the vendor report malformed options using the unmodified
				// suffix rather than lending this option a later positional token.
				if (!next || next.startsWith("-")) {
					for (let j = i + 1; j < argv.length; j++) result.push(argv[j]);
					break;
				}
				result.push(next);
				i++;
			}
		}
	}
	return { argv: result, model, plannerModel, debug, dryRun };
}

async function writeDisabledTelemetry(file: string): Promise<void> {
	const target = path.resolve(file);
	const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
	try {
		await mkdir(path.dirname(target), { recursive: true });
		await writeFile(temporary, `${JSON.stringify({ disabled: true, sent: false }, null, 2)}\n`, {
			mode: 0o600,
			flag: "wx",
		});
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		const message = error instanceof Error ? error.message : String(error);
		console.error(`OpenWiki: could not write telemetry file "${file}": ${message}`);
	}
}

/** Run the in-process repository-only OpenWiki CLI. */
export async function runOpenWikiCommand(argv: string[]): Promise<number> {
	if (argv.length === 0) {
		process.stdout.write(HELP);
		return 0;
	}

	const controller = new AbortController();
	let interrupted = false;
	const abort = () => {
		interrupted = true;
		controller.abort();
	};
	process.once("SIGINT", abort);
	process.once("SIGTERM", abort);
	const completed = Promise.withResolvers<void>();
	let drainOnExit = false;
	const unregisterCleanup = postmortem.register(
		"openwiki",
		() => {
			abort();
			if (drainOnExit) return completed.promise;
		},
		{ exitOnly: true },
	);
	let debug = false;
	try {
		const agentDir = getAgentDir();
		await configureOpenWikiHome(agentDir);
		const {
			parseCommand,
			resolvePageConcurrency,
			resolveRepositoryRoot,
			previewRepositoryFiles,
			readRepositoryRunState,
			startEmbeddedVisualizeServer,
			exportStaticVisualizer,
			runNativeRepositoryGeneration,
		} = await loadOpenWikiVendor();
		if (controller.signal.aborted) return 130;
		if (UNSUPPORTED.has(argv[0])) throw new Error(`OpenWiki ${argv[0]} is not supported by OMP.`);
		const management = argv[0] === "visualize";
		if (management && argv.includes("--dry-run")) throw new Error("--dry-run requires --init or --update.");
		const parsed = management
			? { argv, model: undefined, plannerModel: undefined, debug: false, dryRun: false }
			: extractModelAndDebug(argv);
		debug = parsed.debug;
		const command = parseCommand(parsed.argv);
		if (command.kind === "help") {
			process.stdout.write(HELP);
			return 0;
		}
		if (command.kind === "error") throw new Error(command.message);
		if (parsed.dryRun && (command.kind !== "run" || command.command === "chat")) {
			throw new Error("--dry-run requires --init or --update.");
		}
		if (command.kind === "visualize") {
			drainOnExit = !command.exportDir;
			const { getOpenWikiVisualAssets }: typeof OpenWikiVisualAssets = require("../openwiki/visual-assets");
			const assets = await getOpenWikiVisualAssets();
			if (controller.signal.aborted) return 130;
			const cwd = process.cwd();
			// The parser uses "openwiki" for both the default and an explicit relative path.
			const usesDefault =
				command.wikiDir === "openwiki" &&
				!parsed.argv.some(
					(arg, i) => i > 0 && arg === command.wikiDir && !OPENWIKI_VALUE_FLAGS.has(parsed.argv[i - 1]),
				);
			const wikiRoot = path.resolve(
				usesDefault ? await resolveRepositoryRoot(cwd).catch(() => cwd) : cwd,
				command.wikiDir,
			);
			if (command.exportDir) {
				const result = await exportStaticVisualizer({
					wikiRoot,
					outputDir: path.resolve(command.exportDir),
					assets,
				});
				process.stdout.write(
					`Exported static visualizer to ${result.outputDir} (${result.graph.nodes.length} pages, ${result.graph.edges.length} links).\n`,
				);
				return 0;
			}
			const server = await startEmbeddedVisualizeServer({
				wikiRoot,
				port: command.port,
				open: command.open,
				assets,
			});
			try {
				process.stdout.write(`OpenWiki visualizer: ${server.url}\nPress Ctrl-C to stop.\n`);
				if (!controller.signal.aborted) {
					const stopped = Promise.withResolvers<void>();
					controller.signal.addEventListener("abort", () => stopped.resolve(), { once: true });
					await stopped.promise;
				}
			} finally {
				await server.close();
			}
			return 0;
		}
		if (command.kind !== "run" || command.mode !== "code") {
			throw new Error("This OpenWiki operation is not supported by OMP.");
		}
		if (command.command === "chat") {
			if (!command.userMessage && !command.print) {
				process.stdout.write(HELP);
				return 0;
			}
			throw new Error("OpenWiki chat is not supported by OMP; specify --init or --update.");
		}
		drainOnExit = !parsed.dryRun;
		const scope = { cwd: process.cwd(), agentDir };
		if (parsed.dryRun) {
			const { previewOpenWikiModels }: typeof OpenWikiModelSelection = require("../openwiki/model-selection");
			const root = await resolveRepositoryRoot(scope.cwd);
			const [{ page, planner }, files] = await Promise.all([
				previewOpenWikiModels(scope, parsed.model, parsed.plannerModel),
				previewRepositoryFiles(root, command.command),
			]);
			const printPaths = (paths: string[]) => {
				for (const item of paths) process.stdout.write(`  ${JSON.stringify(item)}\n`);
				if (paths.length === 0) process.stdout.write("  (none)\n");
			};
			process.stdout.write(`OpenWiki dry run: ${command.command}\nRepository: ${root}\n`);
			process.stdout.write(
				`Page model selection (${page.source}): ${page.selector ?? "(automatic)"}\n${page.reason}\n` +
					`Planner model selection (${planner.source}): ${planner.selector ?? "(automatic)"}\n${planner.reason}\n`,
			);
			process.stdout.write(`Source snapshot candidates (${files.sourcePaths.length}):\n`);
			printPaths(files.sourcePaths);
			process.stdout.write("Snapshot candidates are not a complete list of files the model may read.\n");
			if (files.update) {
				if (files.update.changedPaths) {
					process.stdout.write(`Changed paths since completed run ${files.update.baselineGitHead}:\n`);
					printPaths(files.update.changedPaths);
				} else {
					process.stdout.write("Changed paths since completed run: unavailable (no comparable baseline).\n");
				}
				const pages = files.update.pageBaselines;
				if (pages.length > 0) {
					const changes = [...new Set(pages.flatMap(page => page.changedPaths ?? []))].sort();
					const unknown = pages.filter(page => !page.changedPaths).length;
					process.stdout.write(
						`Changed paths across page baselines${unknown ? ` (${unknown} unavailable)` : ""}:\n`,
					);
					printPaths(changes);
				}
			}
			process.stdout.write(`Wiki output scope: ${path.join(root, "openwiki")}\n`);
			if (command.command === "init") {
				process.stdout.write("A real init replaces an existing Wiki except openwiki/INSTRUCTIONS.md.\n");
			}
			process.stdout.write(`Existing factual Wiki pages (${files.existingWikiPages.length}):\n`);
			printPaths(files.existingWikiPages);
			process.stdout.write(
				"Actual pages are determined by the model during generation. No model calls, Wiki or telemetry writes.\n",
			);
			return 0;
		}
		const { createOpenWikiModel }: typeof OpenWikiModel = require("../openwiki/model");
		if (controller.signal.aborted) return 130;
		if (command.telemetryFile) await writeDisabledTelemetry(command.telemetryFile);
		const pageConcurrency = resolvePageConcurrency();
		const root = await resolveRepositoryRoot(scope.cwd);
		const { materializeOpenWikiSkills }: typeof OpenWikiResources = require("../openwiki/resources");
		const skillsDir = await materializeOpenWikiSkills(agentDir);
		if (controller.signal.aborted) return 130;
		const selected = await createOpenWikiModel(scope, parsed.model, controller.signal);
		let planner = selected;
		try {
			if (controller.signal.aborted) return 130;
			planner = await selected.createPlannerModel(parsed.plannerModel);
			if (controller.signal.aborted) return 130;
			const wikiDir = path.join(root, "openwiki");
			try {
				await mkdir(wikiDir);
			} catch (error) {
				if (!isEexist(error)) throw error;
				if (!(await lstat(wikiDir)).isDirectory())
					throw new Error("Refusing to use openwiki: expected a real directory below the repository root.");
			}
			const language = command.language ?? ((await readRepositoryRunState(root)) ? null : "zh-CN");
			if (debug)
				process.stderr.write(
					`OpenWiki debug: model=${selected.modelId} plannerModel=${planner.modelId} pageConcurrency=${pageConcurrency}\n`,
				);
			const printOutput: string[] | undefined = command.print ? [] : undefined;
			const result = await runNativeRepositoryGeneration({
				root,
				mode: command.command,
				language,
				force: Boolean(command.userMessage?.trim()),
				planningContext: command.userMessage,
				modelId: selected.modelId,
				model: selected.model,
				plannerModel: planner.model,
				pageConcurrency,
				embedded: true,
				skillsDir,
				signal: controller.signal,
				onEvent: event => {
					if (event.type === "text") {
						if (printOutput) printOutput.push(event.text);
						else process.stdout.write(event.text);
					} else if (event.type === "repository_progress") {
						const progress = `OpenWiki: ${event.stage}${event.resumed ? " (resumed)" : ""}${event.page ? ` ${event.page}` : ""}\n`;
						if (printOutput) printOutput.push(progress);
						else process.stderr.write(progress);
					} else if (debug && event.type === "debug") process.stderr.write(`OpenWiki debug: ${event.message}\n`);
					else if (debug && event.type === "tool_start")
						process.stderr.write(
							`OpenWiki debug: tool ${event.name} started${event.page ? ` (${event.page})` : ""}\n`,
						);
					else if (debug && event.type === "tool_end")
						process.stderr.write(
							`OpenWiki debug: tool ${event.name} ${event.status}${event.page ? ` (${event.page})` : ""}\n`,
						);
				},
			});
			if (controller.signal.aborted) return 130;
			const text = printOutput?.join("").trim();
			if (text) process.stdout.write(`${text}\n`);
			if (result.partialFailure) {
				process.stderr.write("OpenWiki generation did not complete all pages; run update to retry.\n");
				return 1;
			}
			// Only claim a generated wiki exists in AGENTS.md after generation succeeded;
			// a failed, interrupted, or partial run leaves the repository note untouched.
			await updateOpenWikiAgentInstructions(root);
			try {
				await writeFile(path.join(wikiDir, "INSTRUCTIONS.md"), "", { flag: "wx" });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
			if (result.skipped) process.stdout.write("OpenWiki is up to date.\n");
			return 0;
		} finally {
			if (planner !== selected) planner.dispose();
			selected.dispose();
		}
	} catch (error) {
		if (interrupted) {
			process.stderr.write("OpenWiki cancelled.\n");
			return 130;
		}
		const message =
			debug && error instanceof Error
				? (error.stack ?? error.message)
				: error instanceof Error
					? error.message
					: String(error);
		process.stderr.write(`${message}\n`);
		return 1;
	} finally {
		process.off("SIGINT", abort);
		process.off("SIGTERM", abort);
		unregisterCleanup();
		completed.resolve();
	}
}
