import * as path from "node:path";
import type { Context } from "./suite";

/** A local LSP formatter that replaces the first line of .curf files. */
export async function installFormatServer(t: Context, firstLine: string) {
	const callLog = path.join(t.dir, "format-request.txt");
	const bootLog = path.join(t.dir, "formatter-ready.txt");
	const lsp = path.join(t.dir, "formatter.ts");
	await Bun.write(
		lsp,
		`await Bun.write(${JSON.stringify(bootLog)}, "ready");
let pending = Buffer.alloc(0);
for await (const chunk of process.stdin) {
	pending = Buffer.concat([pending, Buffer.from(chunk)]);
	for (;;) {
		const boundary = pending.indexOf("\\r\\n\\r\\n");
		if (boundary < 0) break;
		const length = Number(/Content-Length:\\s*(\\d+)/i.exec(pending.subarray(0, boundary).toString())?.[1]);
		const end = boundary + 4 + length;
		if (pending.length < end) break;
		const message = JSON.parse(pending.subarray(boundary + 4, end).toString());
		pending = pending.subarray(end);
		if (message.method === "exit") process.exit(0);
		if (message.id === undefined) continue;
		let result = null;
		if (message.method === "initialize") result = { capabilities: { documentFormattingProvider: true, textDocumentSync: 1 } };
		if (message.method === "textDocument/formatting") {
			await Bun.write(${JSON.stringify(callLog)}, message.params.textDocument.uri);
			result = [{ range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } }, newText: ${JSON.stringify(firstLine)} }];
		}
		const body = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
		process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\\r\\n\\r\\n" + body);
	}
}
`,
	);
	const marker = "formatter-root";
	await Bun.write(path.join(t.cwd, marker), "");
	const agent = path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "agent");
	await Bun.write(
		path.join(agent, "lsp.json"),
		JSON.stringify({
			servers: {
				fixture: {
					command: process.execPath,
					args: [lsp],
					fileTypes: [".curf"],
					rootMarkers: [marker],
					languageId: "curf",
					isLinter: true,
				},
			},
		}),
	);
	return { bootLog, callLog };
}
