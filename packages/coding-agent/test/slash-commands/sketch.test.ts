import { expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import * as opener from "@oh-my-pi/pi-coding-agent/utils/open";
import { keyEvent } from "../helpers/input-harness";
import { createInteractiveModeContext } from "../helpers/interactive-mode-context";
import { LeanSessionKit } from "../helpers/sdk-lean-session";
import { withEnv } from "../helpers/Ucodingagen4";

// The upstream composer corpus's synthetic 2×2 PNG, larger than the server's decode probe.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR4nGP8z8DwnwEKmBhQAAA9+AQBHYLp7wAAAABJRU5ErkJggg==";
const DRAFT = "I’m still editing this draft";

it.each([
	["attaches the complete PNG to the current draft without sending", "submit"],
	["leaves the current draft and artifact directory untouched on cancel", "cancel"],
] as const)("/sketch %s", async (_description, action) => {
	await using kit = new LeanSessionKit("@pi-sketch-");
	const session = await kit.start({ rules: [], getApiKey: async () => "test-key" });
	session.agent.streamFn = createMockModel({ responses: [{ content: ["Unexpected send"] }] }).stream;
	const { sessionManager } = session;
	const artifactsDir = kit.dir.join("artifacts");
	await fs.mkdir(artifactsDir);
	sessionManager.adoptArtifactManager(new ArtifactManager(path.join(artifactsDir, "local"), artifactsDir));
	const ctx = createInteractiveModeContext({ session, sessionManager, settings: session.settings });
	ctx.setHookStatus = ctx.statusLine.setHookStatus;
	const { composer } = ctx;
	const sent: string[] = [];
	composer.onSubmit = text => sent.push(text);
	composer.setText("/sketch");
	const opened = spyOn(opener, "openPath").mockImplementation(() => {});
	try {
		const handled = await withEnv({ OMP_OFFLINE: "0" }, () => executeBuiltinSlashCommand("/sketch", { ctx }));
		expect(handled).toBe(true);
		const address = opened.mock.calls[0]?.[0];
		if (!address) throw new Error("Sketch did not provide a canvas URL");
		const url = new URL(address);
		expect(url.protocol).toBe("http:");
		expect(url.hostname).toBe("127.0.0.1");
		// Bypass ambient proxy settings and never follow redirects off loopback.
		const request = (target: URL, init?: RequestInit) =>
			fetch(target, { ...init, proxy: "", redirect: "error", signal: AbortSignal.timeout(2000) });
		const page = await request(url);
		expect(page.status).toBe(200);
		expect(page.headers.get("content-type")).toStartWith("text/html");
		await page.arrayBuffer();

		// Editing in OMP while the canvas is open must not lose the newer draft.
		composer.setText(DRAFT);
		const result = await request(new URL(action, url), {
			method: "POST",
			headers: { origin: url.origin, "content-type": "text/plain;charset=UTF-8" },
			body: action === "submit" ? PNG : undefined,
		});
		expect(result.status).toBe(200);
		await result.text();

		if (action === "submit") {
			expect(composer.expandedText()).toContain(DRAFT);
			expect(composer.pendingImages).toMatchObject([{ type: "image", mimeType: "image/png", data: PNG }]);
			expect(composer.chips().map(chip => chip.data)).toMatchObject([{ type: "image", n: 1 }]);
			const [link] = composer.pendingImageLinks;
			if (!link) throw new Error("Sketch attachment has no saved PNG");
			expect(path.dirname(link)).toBe(artifactsDir);
			expect(await fs.readFile(link)).toEqual(Buffer.from(PNG, "base64"));
		} else {
			expect(composer.text()).toBe(DRAFT);
			expect(composer.pendingImages).toEqual([]);
			expect(composer.chips()).toEqual([]);
			expect(await fs.readdir(artifactsDir)).toEqual([]);
		}
		expect(sent).toEqual([]);
		expect(session.messages).toEqual([]);
	} finally {
		ctx.shell.input({ type: "key", key: keyEvent("escape") });
		opened.mockRestore();
	}
});
