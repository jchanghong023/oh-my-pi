import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { appendOfflineSystemNotice } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import offlineNoticeShort from "../src/prompts/system/offline-notice-short.md" with { type: "text" };
import offlineNoticeFull from "../src/prompts/system/offline-notice.md" with { type: "text" };
import piPrompt from "../src/prompts/system/pi.md" with { type: "text" };
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// Baseline source: Pi v1.9.0 `packages/coding-agent/src/core/system-prompt.ts`,
// rendered for the four default tools with no skills, project files, extensions,
// or append prompt; paths `/pi/README.md`, `/pi/docs`, `/pi/examples`; cwd `/work`.
// Measured once as 2077 Unicode code points. Daily tests never touch the network.
const PI_V190_BASELINE_CODE_POINTS = 2077;

describe("--pi launch prompt", () => {
	it("uses the fixed prompt and the short intranet notice", async () => {
		const tempDir = await TempDir.create("pi-launch-prompt-");
		const authStorage = createInMemoryAuthStorage();
		try {
			const options = await buildSessionOptions(
				parseArgs(["--pi", "--cwd", tempDir.path()]),
				[],
				undefined,
				new ModelRegistry(authStorage, tempDir.join("models.yml")),
				Settings.isolated({}),
				() => {},
			);
			expect(options.systemPrompt).toBe(piPrompt.trim());
			expect(options.intranetNotice).toBe("short");
			expect(options.customSystemPrompt).toBeUndefined();
			expect(options.appendSystemPrompt).toBeUndefined();
		} finally {
			authStorage.close();
			await tempDir.remove();
		}
	});

	it("stays within the Pi v1.9.0 four-tool baseline with Linux and csh guidance", () => {
		const notice = prompt.render(offlineNoticeShort, { linux: true, csh: true }).trim();
		// The request layer joins the fixed prompt and the appended notice with a blank line.
		const instructions = [piPrompt.trim(), notice].join("\n\n");

		expect([...instructions].length).toBeLessThanOrEqual(PI_V190_BASELINE_CODE_POINTS);
		// The short variant keeps every mandatory constraint rather than truncating the full notice.
		for (const required of [
			"public internet",
			"Missing dependency",
			"Python version",
			"/dev/shm",
			"OMP_CONFIG_ROOT",
			"csh/tcsh",
			"module load",
		]) {
			expect(notice).toContain(required);
		}
		expect(notice.endsWith("</system-notice>")).toBe(true);
	});

	it("keeps the full notice for ordinary OMP_OFFLINE sessions", () => {
		const previousOffline = process.env.OMP_OFFLINE;
		const previousShell = process.env.SHELL;
		try {
			process.env.OMP_OFFLINE = "1";
			process.env.SHELL = "/bin/csh";
			const full = prompt
				.render(offlineNoticeFull, {
					linux: process.platform === "linux",
					csh: true,
				})
				.trim();
			expect(appendOfflineSystemNotice(["base"])).toEqual(["base", full]);

			delete process.env.OMP_OFFLINE;
			expect(appendOfflineSystemNotice(["base"])).toEqual(["base"]);
		} finally {
			if (previousOffline === undefined) delete process.env.OMP_OFFLINE;
			else process.env.OMP_OFFLINE = previousOffline;
			if (previousShell === undefined) delete process.env.SHELL;
			else process.env.SHELL = previousShell;
		}
	});
});
