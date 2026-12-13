import { expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { runSuperpowersScript } from "../../src/spec-driven/superpowers";
import { restoreEnvValue } from "../helpers/settings-test-state";

it("runs listed Superpowers scripts without an irrelevant Node launcher and preserves script failure output", async () => {
	await using workspace = await TempDir.create("@omp-superpowers-");
	const env = Object.fromEntries(
		["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"].map(key => [key, process.env[key]]),
	);
	const agentDir = workspace.join("agent");
	setAgentDir(agentDir);
	try {
		// A file instead of the launcher directory blocks publication on every platform.
		await mkdir(workspace.join("agent", "cache"), { recursive: true });
		await writeFile(workspace.join("agent", "cache", "superpowers-bin"), "");
		const missingSkill = "missing skill directory";
		// The shipped script diagnoses this input before looking for Graphviz.
		const result = await runSuperpowersScript(
			"skills/writing-skills/render-graphs.js",
			[missingSkill],
			workspace.path(),
		);
		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain(workspace.join(missingSkill, "SKILL.md"));

		await expect(
			runSuperpowersScript("skills/brainstorming/scripts/start-server.sh", [], workspace.path()),
		).rejects.toThrow("Could not prepare the bundled node launcher");

		// This shipped JavaScript is an asset, not an authorized entrypoint.
		const supportScript = "skills/brainstorming/scripts/helper.js";
		await expect(runSuperpowersScript(supportScript, [], workspace.path())).rejects.toThrow(
			/Not a bundled skill script/,
		);
	} finally {
		for (const [key, value] of Object.entries(env)) restoreEnvValue(key, value);
		__resetDirsFromEnvForTests();
	}
});
