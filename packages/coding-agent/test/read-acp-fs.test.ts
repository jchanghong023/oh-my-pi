import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";

const BRIDGE_CONTENT = "// content from editor buffer\nexport function greet() { return 'bridge'; }\n";

function textOutput(result: AgentToolResult<ReadToolDetails>): string {
	return result.content
		.filter(c => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

function createSession(cwd: string, bridge?: ClientBridge, settings = Settings.isolated()): ToolSession {
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "artifact-1", path: path.join(cwd, "artifact-1.log") }),
		settings,
		getClientBridge: bridge ? () => bridge : undefined,
	};
}

describe("read tool ACP fs routing", () => {
	let tmpDir: TempDir;

	beforeEach(async () => {
		tmpDir = await TempDir.create("read-acp-fs-test-");
	});

	afterEach(async () => {
		await tmpDir.remove();
	});

	it("routes plain text reads through the bridge and does not call Bun.file().text()", async () => {
		// .ts file so summarize would normally run (read.summarize.enabled defaults to true)
		const filePath = tmpDir.join("example.ts");
		await Bun.write(filePath, "export function greet() { return 'disk'; }\n");

		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => BRIDGE_CONTENT,
		};

		// Wrap Bun.file() to detect any .text() calls
		let textCallCount = 0;
		const origBunFile = Bun.file.bind(Bun);
		const bunFileSpy = spyOn(Bun, "file").mockImplementation(
			(arg: string | URL | Uint8Array | ArrayBufferLike | number, opts?: BlobPropertyBag) => {
				const bunFile = origBunFile(arg as string, opts);
				const origText = bunFile.text.bind(bunFile);
				bunFile.text = async () => {
					textCallCount++;
					return origText();
				};
				return bunFile;
			},
		);

		try {
			const session = createSession(tmpDir.path(), bridge);
			const tool = new ReadTool(session);

			const result = await tool.execute("call-1", { path: filePath });
			const text = textOutput(result);

			expect(text).toContain("content from editor buffer");
			expect(text).not.toContain("return 'disk'");
			expect(textCallCount).toBe(0);
		} finally {
			bunFileSpy.mockRestore();
		}
	});

	it("reports the unsaved editor line count for a structural summary", async () => {
		const filePath = tmpDir.join("summary.ts");
		await Bun.write(filePath, "export const disk = true;\n");
		const bridgeContent = `export function unsaved(): number {
	const one = 1;
	const two = 2;
	return one + two;
}
`;
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => bridgeContent,
		};
		const settings = Settings.isolated({
			"read.summarize.minTotalLines": 0,
			"read.summarize.unfoldUntil": 0,
			"read.summarize.unfoldLimit": 0,
		});
		const tool = new ReadTool(createSession(tmpDir.path(), bridge, settings));

		const result = await tool.execute("call-summary", { path: filePath });
		expect(textOutput(result)).toContain("export function unsaved()");
		expect(result.details?.summary?.elidedSpans).toBe(1);
		expect(result.details?.totalLines).toBe(5);
	});

	it.each(["", ":1-2,4-5"])("tries the bridge once before reading fallback.txt%s from disk", async selector => {
		const filePath = tmpDir.join("fallback.txt");
		await Bun.write(filePath, "disk one\ntwo\nthree\nfour\ndisk five\n");
		let bridgeCalls = 0;
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => {
				bridgeCalls++;
				throw new Error("bridge unavailable");
			},
		};
		const session = createSession(tmpDir.path(), bridge);
		const tool = new ReadTool(session);

		const result = await tool.execute("call-fallback", { path: filePath + selector });
		const text = textOutput(result);

		expect(bridgeCalls).toBe(1);
		expect(text).toContain("disk one");
		expect(text).toContain("disk five");
		if (selector) expect(text).not.toContain("three");
		else expect(text).toContain("three");
	});

	it("applies requested line ranges to bridge content exactly once", async () => {
		const filePath = tmpDir.join("range.txt");
		await Bun.write(filePath, "disk one\ndisk two\ndisk three\n");
		const bridgeContent = "bridge one\nbridge two\nbridge three\n";
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async params => {
				if (typeof params.line !== "number") return bridgeContent;
				const lines = bridgeContent.split("\n");
				const start = Math.max(0, params.line - 1);
				return lines.slice(start, params.limit === undefined ? undefined : start + params.limit).join("\n");
			},
		};

		const session = createSession(tmpDir.path(), bridge);
		const tool = new ReadTool(session);

		const result = await tool.execute("call-range", { path: `${filePath}:2+1` });
		const text = textOutput(result);

		expect(text).toContain("bridge two");
		expect(text).not.toContain("Line 2 is beyond end");
		expect(text).not.toContain("disk two");
	});
});
