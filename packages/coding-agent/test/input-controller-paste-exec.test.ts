/**
 * A collapsed paste whose content opens with a command sigil (Markdown's `![alt](url)`) is pasted
 * text, not a typed command: the composer showed no shell mode, so Enter must not run its lines.
 */
import { describe, expect, it, vi } from "bun:test";
import { mkdir } from "node:fs/promises";
import { richTextToLlmText } from "@oh-my-pi/pi-coding-agent/atoms";
import type { RichText } from "@oh-my-pi/pi-wire";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInputContext } from "./helpers/tcodingagen16";

const PAGE = [
	"![avatar](https://example.com/a.png)",
	"rm -rf build",
	...Array.from({ length: 10 }, (_, i) => `reply ${i + 1}`),
].join("\n");

function setup() {
	const onInputCallback = vi.fn((_input: { text: string; richText?: RichText }) => {});
	const handleBashCommand = vi.fn(async (_command: string, _isExcluded?: boolean) => {});
	const t = createInputContext({ ctx: { onInputCallback, handleBashCommand } });
	const controller = new InputController(t.ctx);
	controller.setupKeyHandlers();
	controller.setupEditorSubmitHandler();
	const enter = async () => {
		t.press("enter");
		await controller.waitForSubmissionDispatches();
	};
	return { ...t, onInputCallback, handleBashCommand, enter };
}

describe("a collapsed paste opening with `!`", () => {
	it.each([
		{ inRepo: false, page: PAGE.replace("https://example.com/", ""), prefixed: false },
		{ inRepo: true, page: PAGE.replace("https://example.com/", ""), prefixed: true },
		{ inRepo: true, page: PAGE, prefixed: false },
		{ inRepo: true, page: PAGE.replace("https://example.com/", "!Keep pasted text intact."), prefixed: false },
		{ inRepo: true, page: PAGE.replace("https://example.com/", "!Keep pasted text"), prefixed: true },
	])("sends paste case %# as a message", async ({ inRepo, page, prefixed }) => {
		using temp = TempDir.createSync("omp-paste-command-");
		if (inRepo) await mkdir(temp.join(".git"));
		const prefix = "!Keep pasted text intact.";
		await Bun.write(temp.join("USER.md"), prefix);
		const t = setup();
		vi.spyOn(t.ctx.sessionManager, "getCwd").mockReturnValue(temp.path());
		t.paste(page);
		await t.enter();
		expect(t.handleBashCommand).not.toHaveBeenCalled();
		expect(t.onInputCallback.mock.calls.map(([input]) => input.text)).toEqual([page]);
		const input = t.onInputCallback.mock.calls[0]![0];
		expect(richTextToLlmText(input.richText ?? input.text).trimEnd()).toBe(prefixed ? `${prefix}\n\n${page}` : page);
	});

	it("still runs as a command behind a typed `!`", async () => {
		const t = setup();
		t.editor.setText("!");
		t.paste(PAGE);
		await t.enter();
		expect(t.handleBashCommand).toHaveBeenCalledTimes(1);
		expect(t.onInputCallback).not.toHaveBeenCalled();
	});
});
