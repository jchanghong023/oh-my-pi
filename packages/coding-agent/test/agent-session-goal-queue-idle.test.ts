/**
 * A `/tan` side discussion carries the owner's own request, so it never holds the owner's run (see
 * `#wakeSources`). The queued-goal gate must follow the same contract, scoped to this session's own tree:
 * an independent side discussion alone, and other sessions' jobs, must not stall the next objective.
 */
import { expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();

/** A manager holding running jobs; `/tan` jobs carry `request`, and `owner` places them in a session's tree. */
function managerWith(...jobs: Array<{ tan?: boolean; owner: string }>): AsyncJobManager {
	const manager = new AsyncJobManager({});
	h.defer(() => manager.cancelAll(undefined, "test over"));
	for (const [index, spec] of jobs.entries()) {
		const run = Promise.withResolvers<void>();
		manager.register(
			"task",
			`job ${index}`,
			async () => {
				await run.promise;
				return "";
			},
			{
				ownerId: spec.owner,
				agentId: `Agent${index}`,
				...(spec.tan ? { request: "discuss this in the background" } : {}),
			},
		);
	}
	return manager;
}

it("starts the next queued goal while only a /tan side discussion is running", () => {
	const { session } = h.create({ agentId: "Main", asyncJobManager: managerWith({ tan: true, owner: "Main" }) });
	expect(session.isGoalQueueIdle()).toBe(true);
});

it("starts the next queued goal while descendants of an independent /tan are running", () => {
	const { session } = h.create({
		agentId: "Main",
		asyncJobManager: managerWith({ tan: true, owner: "Main" }, { owner: "Agent0" }, { owner: "Agent1" }),
	});
	expect(session.isGoalQueueIdle()).toBe(true);
});

it("starts the next queued goal when another session holds an ordinary background job", () => {
	const { session } = h.create({
		agentId: "Main",
		asyncJobManager: managerWith({ tan: true, owner: "Main" }, { owner: "OtherSession" }),
	});
	expect(session.isGoalQueueIdle()).toBe(true);
});

it("still waits for this session's own background job before the next queued goal", () => {
	const { session } = h.create({
		agentId: "Main",
		asyncJobManager: managerWith({ tan: true, owner: "Main" }, { owner: "Main" }),
	});
	expect(session.isGoalQueueIdle()).toBe(false);
});
