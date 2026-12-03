import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { isSettingsInitialized, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { loadBundledAgents } from "@oh-my-pi/pi-coding-agent/task/agents";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { mockDiscovery } from "./helpers/Ucodingagen10";

const mockApiSource = "test/interactive-terminal-long-log";

it("shows the delegated Scout report in the read card instead of the selected log body", async () => {
	registerMockApi(mockApiSource);
	using _mockApi = { [Symbol.dispose]: () => unregisterCustomApis(mockApiSource) };
	using _discovery = mockDiscovery(loadBundledAgents());
	await using kit = new LeanSessionKit("@omp-terminal-long-log-", { keys: ["mock"] });
	const cwd = kit.dir.path();
	const log = "startup.log";
	const selection = `${log}:996-1001`;
	const scoutTarget = `${path.join(cwd, selection)}:raw`;
	const rawPackets = ["raw-error-packet", "raw-retry-packet", "raw-ready-packet"];
	const report = [
		"First failure: connection refused (line 996).",
		"Two retries timed out (lines 997 and 999).",
		"Startup then recovered (line 1001).",
		"Coverage: lines 996 through 1001.",
	];
	await Bun.write(
		path.join(cwd, log),
		"TRACE idle heartbeat\n".repeat(995) +
			[
				`ERROR connect refused packet=${rawPackets[0]}`,
				`WARN retry timeout packet=${rawPackets[1]}`,
				"INFO backoff elapsed",
				`WARN retry timeout packet=${rawPackets[1]}`,
				"INFO connected",
				`INFO ready packet=${rawPackets[2]}`,
			].join("\n"),
	);

	const scout = createMockModel({
		id: "log-scout",
		responses: [
			context => {
				const assignment = context.messages.findLast(message => message.role === "user")?.content;
				const text =
					typeof assignment === "string"
						? assignment
						: assignment?.map(part => (part.type === "text" ? part.text : "")).join("\n");
				if (!text?.includes(JSON.stringify(scoutTarget))) {
					return { throw: "Scout did not receive the selected log target" };
				}
				return {
					content: [
						{
							type: "toolCall",
							id: "scout-read",
							name: "read",
							arguments: { path: scoutTarget, i: "Read log evidence" },
						},
					],
				};
			},
			context => {
				const evidence = context.messages.findLast(
					message => message.role === "toolResult" && message.toolCallId === "scout-read",
				);
				if (evidence?.role !== "toolResult" || evidence.toolName !== "read" || evidence.isError) {
					return { throw: `Scout could not read the selected log evidence: ${Bun.inspect(evidence?.content)}` };
				}
				const body = evidence.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
				if (!rawPackets.every(packet => body.includes(packet))) {
					return { throw: "Scout did not receive the selected raw log evidence" };
				}
				return { content: [`## Log report\n\n${report.map(finding => `**${finding}**`).join("\n\n")}`] };
			},
		],
	});
	const finished = "Log inspection finished.";
	const main = createMockModel({
		id: "log-main",
		responses: [
			{
				content: [
					{
						type: "toolCall",
						id: "parent-read",
						name: "read",
						arguments: { path: `${selection}:raw`, i: "Inspect startup log" },
					},
				],
			},
			// Do not repeat the report in the assistant reply; visible evidence must come from the read card.
			{ content: [finished] },
		],
	});

	// Session titles and task labels can fall back to @smol. Keep their requests
	// off the Scout's scripted read/report turns.
	const tiny = createMockModel({ id: "log-title", handler: { content: ["<title>Startup log inspection</title>"] } });
	using _models = vi.spyOn(kit.modelRegistry, "getAvailable").mockReturnValue([main, scout, tiny]);
	const settings = Settings.isolated({
		"startup.quiet": true,
		"display.toolActivity": "detailed",
		"read.toolResultPreview": true,
		"async.enabled": false,
		"task.workerThreads": 0,
		"task.structured": false,
		"tools.approval": { read: "allow", task: "allow" },
		"compaction.enabled": false,
		"retry.enabled": false,
		"advisor.enabled": false,
		modelRoles: { default: "mock/log-main", smol: "mock/log-scout", tiny: "mock/log-title" },
	});
	initTheme();
	// The status line reads the process settings even when the session has isolated overrides.
	if (!isSettingsInitialized()) await Settings.init({ inMemory: true });
	const result = await kit.create({
		settings,
		model: main,
		toolNames: ["read", "task"],
		rules: [],
		enableIrc: false,
		cacheWarming: "off",
		hasUI: true,
		autoApprove: true,
		bindProcessState: false,
	});
	const { session } = result;
	const term = createModeTerminal({ columns: 120, rows: 36, settings });
	const mode = new InteractiveMode(
		session,
		"test",
		result.setToolUIContext,
		undefined,
		undefined,
		result.eventBus,
		term.frame,
		result.subagentEventBus,
	);
	try {
		await mode.init({ suppressWelcomeIntro: true });
		// Expand before the card is painted, so hidden raw output cannot pass the assertion.
		term.press("ctrl+o");
		await term.waitFor(rows => rows.some(row => row.includes("Tool output expansion: enabled")));
		const submission = mode.getUserInput();
		term.paste("Inspect the service startup log.");
		term.press("enter");
		const input = await submission;
		try {
			await session.prompt(input.text, { expandPromptTemplates: input.expandPromptTemplates });
		} finally {
			mode.finishPendingSubmission(input);
		}
		await term.waitFor(rows => rows.some(row => row.includes(finished)));
		const transcript = term.text();
		for (const finding of report) expect(transcript).toContain(finding);
		for (const packet of rawPackets) expect(transcript).not.toContain(packet);
	} finally {
		try {
			mode.stop();
			await mode.shell.stop();
		} finally {
			term.dispose();
		}
	}
}, 15_000);
