import { expect, it } from "bun:test";
import { useSessionHarness } from "../helpers/agent-session-8";
import { tuiSlash } from "../helpers/codingagen-29";

const harness = useSessionHarness();

it("fork regression: /workspace toggles the reminder only in the current session without submitting a prompt", async () => {
	const current = harness.create();
	const other = harness.create();
	const commands = tuiSlash(current);

	expect(await commands.run("/workspace")).toBe(true);
	expect(current.session.isWorkspaceModeEnabled()).toBe(true);
	expect(other.session.isWorkspaceModeEnabled()).toBe(false);

	expect(current.mock.calls).toEqual([]);
	expect(await commands.run("/workspace")).toBe(true);
	expect(current.session.isWorkspaceModeEnabled()).toBe(false);
});
