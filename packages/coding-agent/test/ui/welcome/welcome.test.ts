/**
 * `composer/welcome` corpus: the welcome card across tip rolls, version
 * changes, and the intro animation (terminal clock).
 */
import type { Keybinding } from "@oh-my-pi/pi-coding-agent/config/keybindings/app-keybindings";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { jsx } from "@oh-my-pi/pi-tui";
import { CORPUS_NOW } from "@oh-my-pi/pi-tui/testing/corpus";
import { formatKey, type KeyStyle } from "@oh-my-pi/pi-tui/theme/keys";
import "../../../src/ui/styles/welcome";
import { welcomeTip } from "../../../src/ui/welcome/tips";
import { Welcome, WelcomeModel } from "../../../src/ui/welcome/welcome";
import { stagedSuite } from "../status/corpus-suite";

interface WelcomeInputs {
	readonly version: string;
	/** `{ nagRoll, tipRoll }`, or one roll for both. */
	readonly random: number | { readonly nagRoll: number; readonly tipRoll: number };
}

stagedSuite("composer/welcome", (corpusCase, env) => {
	const inputs = corpusCase.inputs as WelcomeInputs;
	const rolls = typeof inputs.random === "number" ? { nagRoll: inputs.random, tipRoll: inputs.random } : inputs.random;
	// Captured on macOS (modifier keycaps) under the unicode symbol preset, classic renderer.
	const tip = welcomeTip({ ...rolls, preset: "unicode", tern: false });
	const keyStyle: KeyStyle = { preset: "unicode", platform: "darwin" };
	const keybindings = KeybindingsManager.inMemory();
	const model = new WelcomeModel(inputs.version);
	const steps = new Map<string, () => void>([
		["prerelease version", () => model.version.set("14.2.0-beta.1")],
		["t=0", () => model.playIntro(CORPUS_NOW)],
		["settled", () => model.stopIntro()],
	]);
	return {
		tree: jsx(Welcome, {
			version: model.version,
			tip: () => tip,
			keys: () => ({
				...keyStyle,
				action: (action: string) => {
					const key = keybindings.keysFor(action as Keybinding)[0];
					return key && formatKey(key, keyStyle);
				},
			}),
			introStart: model.introStart,
		}),
		step(label) {
			const frame = /^t=(\d+)$/.exec(label);
			if (frame && label !== "t=0") return env.setNow(CORPUS_NOW + Number(frame[1]));
			const step = steps.get(label);
			if (!step) throw new Error(`welcome: unknown stage ${label}`);
			step();
		},
	};
});
