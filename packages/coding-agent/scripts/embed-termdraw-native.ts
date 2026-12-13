import { rm } from "node:fs/promises";
import * as path from "node:path";
import type { BunPlugin } from "bun";
import type { NativeEmbedTarget } from "../../natives/scripts/embed-native";

const LIBRARY_NAMES: Readonly<Record<string, string>> = {
	darwin: "libopentui.dylib",
	linux: "libopentui.so",
	win32: "opentui.dll",
};

const OPENTUI_CORE_JS = /[/\\]node_modules[/\\]@opentui[/\\]core[/\\](?!.*[/\\]node_modules[/\\]).+\.js$/;

// Match the binding, not the generated chunk name: Bun cannot embed a
// computed package path in standalone builds.
const NATIVE_BINDING = `var module = await import(\`@opentui/core-\${process.platform}-\${process.arch}/index.ts\`);
var targetLibPath = module.default;`;

const EMBEDDED_NATIVE_HELPER = path.join(import.meta.dir, "termdraw-native-runtime.ts");

function importPath(filename: string): string {
	return JSON.stringify(filename.replaceAll(path.sep, "/"));
}

export function embedTermDrawNative({ platform, arch }: NativeEmbedTarget): BunPlugin {
	return {
		name: "omp-embed-termdraw-native",
		setup(build) {
			let replacedIn: string | undefined;
			let sawOpenTuiCore = false;
			build.onLoad({ filter: OPENTUI_CORE_JS }, async ({ path: sourcePath }) => {
				sawOpenTuiCore = true;
				const source = await Bun.file(sourcePath).text();
				const offset = source.indexOf(NATIVE_BINDING);
				if (offset === -1) return;
				const end = offset + NATIVE_BINDING.length;
				if (replacedIn || source.indexOf(NATIVE_BINDING, end) !== -1) {
					const first = replacedIn ?? sourcePath;
					throw new Error(
						`Cannot embed the native OpenTUI library: multiple loader bindings in ${first}${first === sourcePath ? "" : ` and ${sourcePath}`}.`,
					);
				}
				replacedIn = sourcePath;
				const libraryName = LIBRARY_NAMES[platform];
				if (!libraryName) throw new Error(`No native OpenTUI library for ${platform}-${arch}.`);
				const packageName = `@opentui/core-${platform}-${arch}`;
				let libraryPath: string;
				try {
					libraryPath = path.join(
						path.dirname(Bun.resolveSync(packageName, path.dirname(sourcePath))),
						libraryName,
					);
				} catch (cause) {
					throw new Error(
						`Missing ${packageName}; for cross-builds run bun install --frozen-lockfile --os='*' --cpu='*'.`,
						{ cause },
					);
				}
				let binding = `import ompOpenTUIAsset from ${importPath(libraryPath)} with { type: "file" };\n`;
				if (platform === "linux") {
					// In intranet mode, hand dlopen a real cache path instead of letting
					// Bun extract the virtual file to its own temporary directory.
					const bytes = await Bun.file(libraryPath).bytes();
					const hash = Bun.hash.xxHash64(bytes).toString(16).padStart(16, "0");
					binding += `import { resolveTermDrawNativePath } from ${importPath(EMBEDDED_NATIVE_HELPER)};\n`;
					binding += `var targetLibPath = await resolveTermDrawNativePath(ompOpenTUIAsset, import.meta.dir, ${JSON.stringify({ filename: libraryName, hash, size: bytes.length })});`;
				} else {
					binding += "var targetLibPath = ompOpenTUIAsset;";
				}
				return {
					contents: source.slice(0, offset) + binding + source.slice(end),
					loader: "js",
				};
			});
			build.onEnd(async result => {
				// Programs that never import @opentui/core (SDK hosts and other
				// drawing-free entries) have no library to embed.
				if (!result.success || replacedIn || !sawOpenTuiCore) return;
				// Bun writes the executable before onEnd. Do not leave a broken
				// standalone binary at the requested output path.
				if (build.config.compile) await rm(result.outputs[0].path, { force: true });
				throw new Error("Cannot embed the native OpenTUI library: no loader binding found in @opentui/core.");
			});
		},
	};
}
