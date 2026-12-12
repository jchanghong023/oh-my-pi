import * as path from "node:path";
import type { BunPlugin } from "bun";
import type { NativeEmbedTarget } from "../../natives/scripts/embed-native";

const LIBRARY_NAMES: Readonly<Record<string, string>> = {
	darwin: "libopentui.dylib",
	linux: "libopentui.so",
	win32: "opentui.dll",
};

// This is the native path binding in the pinned @opentui/core bundle. Replace
// it only in standalone builds, since Bun cannot embed a computed package path.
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
			build.onLoad({ filter: /[/\\]@opentui[/\\]core[/\\]index-kgg0v67t\.js$/ }, async ({ path: sourcePath }) => {
				const source = await Bun.file(sourcePath).text();
				if (!source.includes(NATIVE_BINDING)) {
					throw new Error(`Cannot embed the native OpenTUI library: the loader in ${sourcePath} has changed.`);
				}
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
					contents: source.replace(NATIVE_BINDING, () => binding),
					loader: "js",
				};
			});
		},
	};
}
