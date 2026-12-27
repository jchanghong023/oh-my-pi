import * as path from "node:path";
// Deep import: the pi-utils barrel loads the host native addon, which is
// absent on cross-compiling release runners.
import { APP_NAME, USER_AGENT, VERSION } from "@oh-my-pi/pi-utils/dirs";
import { embeddedAddonFiles, type NativeEmbedTarget } from "../../natives/scripts/embed-native";
import { author } from "../package.json" with { type: "json" };
import { buildDocsIndexPayload } from "./generate-docs-index";
import { embeddedBundledWorkflowFiles } from "./embed-bundled-workflows";
import { embeddedRelayExtensionFiles } from "./embed-relay-extension";
import { createJsonParsePlugin } from "./json-parse-plugin";
import { createLegacyPiVirtualModulePlugin } from "./legacy-pi-virtual-module";
import { brandWindowsExecutable, type WindowsBranding } from "./windows-branding";

/** Native runtime dependencies always resolved from the on-demand install instead of embedded into compiled binaries. */
export const COMPILED_EXTERNAL_DEPENDENCIES: readonly string[] = Object.freeze([
	"@huggingface/transformers",
	"fastembed",
	"onnxruntime-node",
]);

/** Inputs shared by local and release coding-agent binary builds. */
export interface CodingAgentCompileOptions {
	/** Absolute repository root used for package resolution. */
	readonly repoRoot: string;
	/** Absolute CLI entrypoint. */
	readonly entrypoint: string;
	/** Absolute standalone executable output path. */
	readonly outfile: string;
	/**
	 * Native addon target embedded for the runtime loader to extract; `null`
	 * compiles without one (probe builds that never load the addon).
	 */
	readonly native: NativeEmbedTarget | null;
	/** Optional compilation runtime target. */
	readonly target?: Bun.Build.CompileTarget;
	/** Compile the CLI to machine code. SDK hosts and cross-builds retain bytecode. */
	readonly aot?: boolean;
	/** Optional unmodified Bun executable used as the standalone runtime template. */
	readonly executablePath?: string;
	/** Match release builds that minify identifiers while retaining names. */
	readonly minifyIdentifiers?: boolean;
	/** Include the exact generated HTML viewer instead of relying on a hosting channel. */
	readonly embedExportViewer?: boolean;
	/** Disable Bun's built-in Darwin signing before the caller re-signs. */
	readonly skipBuiltinCodesign?: boolean;
}

/** omp's Windows executable identity, stamped over Bun's. */
const OMP_WINDOWS_BRANDING: WindowsBranding = {
	name: APP_NAME,
	icon: path.join(import.meta.dir, "..", "assets", "omp.ico"),
	title: APP_NAME,
	publisher: author.name,
	version: VERSION,
	description: `${APP_NAME} coding agent`,
	copyright: `Copyright (c) ${author.name}`,
};

/** Read the generated manifest after generation, then embed the matching script as text. */
export async function embeddedExportViewerDefine(repoRoot: string): Promise<Record<string, string>> {
	const agentDir = path.join(repoRoot, "packages/coding-agent");
	const { file } = await Bun.file(path.join(agentDir, "src/export/html/viewer.generated.json")).json();
	const viewer = await Bun.file(path.join(agentDir, "export-assets", file)).text();
	return { __OMP_EMBEDDED_EXPORT_VIEWER__: JSON.stringify(viewer) };
}

/**
 * Compile the coding-agent executable with its legacy Pi compatibility module
 * graph supplied by an in-memory build plugin rather than generated files.
 * Windows executables get omp's icon and version resources in place of Bun's.
 */
export async function compileCodingAgent(options: CodingAgentCompileOptions): Promise<void> {
	const windows = options.target ? options.target.startsWith("bun-windows") : process.platform === "win32";
	const previousCodesignSetting = Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
	if (options.skipBuiltinCodesign) {
		Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = "1";
	}
	try {
		const output = await Bun.build({
			entrypoints: [options.entrypoint],
			root: options.repoRoot,
			external: options.aot
				? [...COMPILED_EXTERNAL_DEPENDENCIES, "proxy-agent", "yauzl"]
				: [...COMPILED_EXTERNAL_DEPENDENCIES],
			// AOT type-checks the vendored OpenSpec source too; its compiler settings differ from the CLI's.
			...(options.aot ? { tsconfig: path.join(options.repoRoot, "tsconfig.aot.json") } : {}),
			files: {
				...(options.native ? await embeddedAddonFiles(options.native) : {}),
				...(await embeddedRelayExtensionFiles()),
				...(await embeddedBundledWorkflowFiles()),
			},
			define: {
				"process.env.PI_COMPILED": JSON.stringify("true"),
				"process.env.PI_DOCS_EMBED": JSON.stringify((await buildDocsIndexPayload()).payload),
				...(options.embedExportViewer ? await embeddedExportViewerDefine(options.repoRoot) : {}),
			},
			// The JIT build uses bytecode to avoid parsing the full bundle at startup.
			format: "esm",
			bytecode: !options.aot,
			splitting: true,
			// The legacy Pi registry lazily imports every exported module, so side-effect-only
			// modules (e.g. tui `painters/input.ts` and `widgets/input.ts`) become facade chunks
			// holding only identical imports of shared chunks: same content, same hash. Mirror
			// each source path so same-named modules in different directories never collide.
			naming: { chunk: "chunks/[dir]/[name]-[hash].[ext]" },
			minify: {
				identifiers: options.minifyIdentifiers ?? false,
				keepNames: true,
			},
			plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin()],
			compile: {
				// User-installed extensions and custom commands are not known until runtime.
				...(options.aot ? { aot: true, aotAllowCodeFromDisk: true } : {}),
				// AOT's PE has a different payload layout; let Bun set the resources on Windows.
				...(options.aot && windows ? { windows: { ...OMP_WINDOWS_BRANDING, hideConsole: false } } : {}),
				// Bun's process-wide fetch User-Agent default. Any explicit
				// provider fingerprint (Anthropic/Codex OAuth) still wins.
				execArgv: [`--user-agent=${USER_AGENT}`],
				...(options.executablePath
					? { executablePath: options.executablePath }
					: options.target
						? { target: options.target }
						: {}),
				outfile: options.outfile,
				autoloadBunfig: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
			throw: false,
		});
		if (!output.success) {
			throw new Error(`Coding-agent binary bundle failed:\n${output.logs.map(log => log.message).join("\n")}`);
		}
		if (windows && !options.aot) {
			await brandWindowsExecutable(output.outputs[0].path, OMP_WINDOWS_BRANDING);
		}
	} finally {
		if (previousCodesignSetting === undefined) {
			delete Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
		} else {
			Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = previousCodesignSetting;
		}
	}
}
