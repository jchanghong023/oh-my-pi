import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { appendOfflineSystemNotice } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { prompt, TempDir } from "@oh-my-pi/pi-utils";
import offlineNoticeFull from "../src/prompts/system/offline-notice.md" with { type: "text" };
import piPrompt from "../src/prompts/system/pi.md" with { type: "text" };
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("--pi launch prompt", () => {
	it("uses the shorter base prompt without restricting the launch", async () => {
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
			expect(options.customSystemPrompt).toBe(piPrompt.trim());
			expect(options.systemPrompt).toBeUndefined();
			expect(options.toolNames).toEqual(["read", "bash", "edit", "write", "task", "wait"]);
			expect(options.restrictToolNames).toBe(true);
		} finally {
			authStorage.close();
			await tempDir.remove();
		}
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
