import { describe, expect, it } from "bun:test";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { appendOfflineSystemNotice } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withEnv } from "./helpers/Ucodingagen4";

describe("--pi launch prompt", () => {
	it("honors an explicit system prompt without widening the seven-tool roster", async () => {
		const systemPrompt = "Use this user-provided prompt.";
		const tempDir = await TempDir.create("pi-launch-prompt-");
		const authStorage = createInMemoryAuthStorage();
		try {
			const options = await buildSessionOptions(
				parseArgs(["--pi", "--cwd", tempDir.path(), "--system-prompt", systemPrompt]),
				[],
				undefined,
				new ModelRegistry(authStorage, tempDir.join("models.yml")),
				Settings.isolated({}),
				() => {},
			);
			expect(options.customSystemPrompt).toBe(systemPrompt);
			expect(options.systemPrompt).toBeUndefined();
			expect(options.toolNames).toEqual(["read", "bash", "edit", "write", "task", "wait", "eval"]);
			expect(options.restrictToolNames).toBe(true);
		} finally {
			authStorage.close();
			await tempDir.remove();
		}
	});

	it("does not add company guidance outside OMP_OFFLINE", async () => {
		await withEnv({ OMP_OFFLINE: undefined, SHELL: "/bin/csh" }, () => {
			expect(appendOfflineSystemNotice(["base"])).toEqual(["base"]);
		});
	});
});
