/**
 * `composer/status-line` corpus: the standalone status bar in every preset
 * (default, minimal, compact, full, custom, no hooks, transparent) through
 * composer placements, extension statuses and live modes.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRoot, isUiNode, setNativeRenderingForTest, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { SymbolPreset } from "@oh-my-pi/pi-tui/theme/schema";
import { getSegmentGalleryEntries } from "../../../src/cli/gallery-fixtures/segments";
import type { StatusLineSegmentId } from "../../../src/config/status-line-schema";
import type { StatusFacts } from "../../../src/ui/status/facts";
import { createStatusLine, statusSegs } from "../../../src/ui/status/status-line";
import "../../../src/ui/styles/status";
import { ensureTheme } from "../../../src/ui/theme/service";
import type { StatusLineSettings } from "../../../src/modes/view-model/status-line/types";
import { corpusStatusFacts } from "./fixture";

describe("status segment gallery", () => {
	let restoreTheme: () => void;
	beforeEach(() => {
		const theme = currentTheme();
		restoreTheme = () => setCurrentTheme(theme);
		ensureTheme();
	});
	afterEach(() => restoreTheme());

	async function rows(id: StatusLineSegmentId, variant: number, preset: SymbolPreset): Promise<string[]> {
		setCurrentTheme(loadThemeSync("dark", { symbolPreset: preset }));
		const entry = getSegmentGalleryEntries().find(entry => entry.id === id);
		const sample = entry?.variants[variant];
		if (!sample) throw new Error(`Missing ${id} sample ${variant}`);
		return (await sample.render(100, false)).map(row => Bun.stripANSI(row).trim());
	}

	test.each(["nerd", "unicode", "ascii"] as const)(
		"draws cost and rewind indicators with the %s preset",
		async preset => {
			const { symbols } = loadThemeSync("dark", { symbolPreset: preset });
			const advisor = symbols.icon("advisor");
			const advisorCost = preset === "ascii" ? `0.08 ${advisor}` : `${advisor} 0.08`;
			const subscription = symbols.icon("subscription");
			const subscriptionUnit = preset === "nerd" ? `${subscription} ` : "S";
			expect(await rows("cost", 0, preset)).toEqual([`$0.42 ★ 2 + ${advisorCost}`]);
			expect(await rows("cost", 1, preset)).toEqual([subscription]);
			expect(await rows("cost", 2, preset)).toEqual([`${subscriptionUnit}0.38 (+1.27)`]);
			expect(await rows("tree", 0, preset)).toEqual([`${symbols.icon("worktree")} 3 ahead /tree`]);
		},
	);

	test("shows the selected child repository beside the workspace path", async () => {
		const { symbols } = loadThemeSync("dark", { symbolPreset: "nerd" });
		expect(await rows("path", 0, "nerd")).toEqual([`${symbols.icon("folder")} /workspace/oh-my-pi ↳ oh-my-pi`]);
	});

	test("shows extension statuses only in the isolated segment", async () => {
		const { symbols } = loadThemeSync("dark", { symbolPreset: "nerd" });
		expect(await rows("status", 0, "nerd")).toEqual([`Indexer ready${symbols.symbol("sep.dot")}Tests passing`]);
	});
});

test("the terminal footer shows the WeLink receiver independently of hook status", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	createRoot(dispose => {
		try {
			const state = { ...corpusStatusFacts(), hooks: ["Extension status"] };
			const facts = signal<StatusFacts>(state);
			const { panel } = createStatusLine({
				settings: () => ({ preset: "default", showHookStatus: false }),
				facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			if (!isUiNode(panel)) throw new Error("Expected the status panel node");
			const contents = () =>
				paintNode(env, panel, 120)
					.rows.map(row => Bun.stripANSI(row))
					.join("\n");
			expect(contents()).not.toContain("WeLink");
			facts.set({ ...state, weLinkActive: true });
			expect(contents()).toContain("WeLink");
			expect(contents()).not.toContain("Extension status");
		} finally {
			dispose();
		}
	});
});

test("the compact status line fits the goal phase when there is room without an extra line", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	createRoot(dispose => {
		try {
			const columns = signal(100);
			const { preview } = createStatusLine({
				settings: () => ({}),
				facts: () => ({ ...corpusStatusFacts(), cwd: "/work", taskGoalStatus: "监督验收中" }),
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				compactColumns: columns,
			});
			const bar = preview(undefined);
			const rows = () => paintNode(env, bar, columns()).rows.map(row => Bun.stripANSI(row));
			expect(rows()).toHaveLength(1);
			expect(rows()[0]).toContain("监督验收中");
			columns.set(20);
			expect(rows()).toHaveLength(1);
			expect(rows()[0]).not.toContain("监督验收中");
		} finally {
			dispose();
		}
	});
});

test("a narrow compact bottom bar drops overflowing segments only for the default preset", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const branch = "feature/long-branch-name-for-a-narrow-status-bar";
	const facts: StatusFacts = {
		...corpusStatusFacts(),
		activeMs: 60_000,
		collab: { role: "host", participantCount: 3 },
		recording: true,
		git: { branch, status: null, pr: null },
	};
	createRoot(dispose => {
		try {
			const settings = signal<StatusLineSettings>({});
			const columns = signal(80);
			const { panel, preview } = createStatusLine({
				settings,
				facts: () => facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				compactColumns: columns,
			});
			for (const bar of [panel as ReturnType<typeof preview>, preview(undefined)]) {
				const rows = () => paintNode(env, bar, columns()).rows.map(row => Bun.stripANSI(row));
				const narrow = rows();
				expect(narrow).toHaveLength(1);
				expect(narrow[0]).toContain("Opus");
				expect(narrow[0]).toContain("1m");
				columns.set(120);
				expect(rows().join("\n")).toContain(branch);
				columns.set(80);
				settings.set({ preset: "custom", leftSegments: ["path", "model", "git"], rightSegments: [] });
				const custom = rows();
				expect(custom.length).toBeGreaterThan(1);
				expect(custom.join("\n")).toContain(branch);
				settings.set({});
			}
		} finally {
			dispose();
		}
	});
});

test("the default status line shows Vim's pending command and visual line count", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>({
				...corpusStatusFacts(),
				vim: { mode: "normal", pending: "15d", selectedLines: 0, display: "text" },
			});
			const { preview } = createStatusLine({
				settings: () => ({}),
				facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			const text = () =>
				paintNode(env, bar, 120)
					.rows.map(row => Bun.stripANSI(row))
					.join("\n");
			expect(text()).toContain("NORMAL 15d");
			facts.set({ ...facts(), vim: { mode: "visual-line", pending: "", selectedLines: 3, display: "text" } });
			expect(text()).toContain("V-LINE 3L");
		} finally {
			dispose();
		}
	});
});

test("compact automatic thinking distinguishes pending, low and high in the model prefix", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const { symbols } = env.theme();
	const auto = symbols.symbol("thinking.autoPending");
	const settings: StatusLineSettings = {
		preset: "custom",
		leftSegments: ["model"],
		rightSegments: [],
		compactThinkingLevel: true,
	};
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>({ ...corpusStatusFacts(), autoThinking: true });
			const preset = signal<StatusLineSettings>(settings);
			const { preview } = createStatusLine({
				settings: preset,
				facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				compactColumns: () => 40,
			});
			const bar = preview(undefined);
			for (const level of [undefined, "low", "high"]) {
				facts.set({ ...facts(), autoResolvedLevel: level });
				const effort = level ? ` ${symbols.symbol(`thinking.${level}`).split(" ")[0]}` : "";
				expect(Bun.stripANSI(paintNode(env, bar, 40).rows[0] ?? "").trim()).toBe(`${auto}${effort} Opus`);
			}
			preset.set({ compactThinkingLevel: true });
			const narrow = Bun.stripANSI(paintNode(env, bar, 40).rows[0] ?? "");
			expect(narrow).toContain(`${auto} ${symbols.symbol("thinking.high").split(" ")[0]} Opus`);
		} finally {
			dispose();
		}
	});
});

test("a pinned thinking level is a suffix by default and folds into the icon when compact", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const dot = env.theme().symbols.symbol("sep.dot").trim();
	const base: StatusLineSettings = {
		preset: "custom",
		leftSegments: ["model"],
		rightSegments: [],
		compactThinkingLevel: false,
	};
	createRoot(dispose => {
		try {
			const facts = signal<StatusFacts>(corpusStatusFacts());
			const settings = signal<StatusLineSettings>(base);
			const { preview } = createStatusLine({
				settings,
				facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			const row = () => Bun.stripANSI(paintNode(env, bar, 40).rows[0] ?? "").trim();
			// The default appends ` · <level>` after the model name.
			const suffix = row();
			expect(suffix).toContain("Opus");
			expect(suffix.indexOf("high")).toBeGreaterThan(suffix.indexOf("Opus"));
			expect(suffix).toContain(dot);
			// The compact level drops the suffix and leads the name with the effort glyph.
			settings.set({ ...base, compactThinkingLevel: true });
			const folded = row();
			expect(folded.indexOf("high")).toBeLessThan(folded.indexOf("Opus"));
			expect(folded).not.toContain(dot);
		} finally {
			dispose();
		}
	});
});

test.each(["high", "persistent"])("compact pinned %s keeps its icon separated from the model name", level => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const { symbols } = env.theme();
	const settings: StatusLineSettings = {
		preset: "custom",
		leftSegments: ["model"],
		rightSegments: [],
		compactThinkingLevel: true,
	};
	createRoot(dispose => {
		try {
			const { preview } = createStatusLine({
				settings: () => settings,
				facts: () => ({ ...corpusStatusFacts(), thinkingLevel: level }),
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			const effort = symbols.symbol(`thinking.${level}`).split(" ")[0];
			expect(Bun.stripANSI(paintNode(env, bar, 40).rows[0] ?? "").trim()).toBe(`${effort} Opus`);
		} finally {
			dispose();
		}
	});
});

test("a queued compaction marks its target on the context gauge, dotting the share it cuts, else the context segment", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const shrink = env.theme().symbols.symbol("context.shrink");
	const base: StatusFacts = {
		...corpusStatusFacts(),
		autoCompact: false,
		context: { tokens: 150_000, window: 200_000, percent: 75 },
	};
	createRoot(dispose => {
		try {
			const facts = signal(base);
			const queue = (pendingCompaction?: StatusFacts["pendingCompaction"]) =>
				facts.set({ ...base, pendingCompaction });
			const settings = signal<StatusLineSettings>({
				preset: "custom",
				leftSegments: ["model"],
				rightSegments: ["context_pct"],
				contextLine: "embedded",
			});
			const { preview } = createStatusLine({
				settings,
				facts,
				placement: () => ({ bar: "none", gap: false, autocomplete: false }),
			});
			const band = preview("top-band");
			const gauge = () => Bun.stripANSI(paintNode(env, band, 60).rows[0] ?? "");

			// 150k of 200k used, the target 50k: the mark a quarter in, the used half past it dotted.
			queue({ method: "spotlight", reason: "idle-timeout", targetTokens: 50_000 });
			expect(gauge()).toMatch(new RegExp(`─{9}${shrink}┄{18}75%─+200K`));
			// No target (a summary): the mark ends the fill.
			queue({ method: "remote" });
			expect(gauge()).toMatch(new RegExp(`─{27}${shrink}75%─+200K`));
			// Already under its target: marked there, nothing dotted.
			queue({ method: "shake", targetTokens: 200_000 });
			expect(gauge()).toMatch(new RegExp(`─{28}75%─+${shrink}200K`));
			queue(undefined);
			expect(gauge()).not.toContain(shrink);

			// Without the gauge carrying the context, its segment takes the mark.
			settings.set({ ...settings(), contextLine: "percentage" });
			queue({ method: "spotlight", targetTokens: 50_000 });
			expect(gauge()).toMatch(new RegExp(`75\\.0%/200K ${shrink}`));
		} finally {
			dispose();
		}
	});
});

test("a compact footer keeps elapsed time beside a right-aligned job count under pressure", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const facts: StatusFacts = {
		...corpusStatusFacts(),
		cwd: "/work/projects/commerce/payment-services/payment-confirmation",
		git: { branch: "feature/payment-confirmation", status: null, pr: null },
		activeMs: 19_000,
		subagents: 3,
		jobs: 2,
		jobGlance: {
			title: "Payment verification",
			headline: { text: "1,234 verified payment requests" },
			blocks: [],
			state: "live",
			updatedAt: 0,
		},
	};
	createRoot(dispose => {
		try {
			const columns = signal(160);
			const { preview } = createStatusLine({
				settings: () => ({}),
				facts: () => facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				compactColumns: columns,
			});
			const bar = preview(undefined);
			const rows = () => paintNode(env, bar, columns()).rows.map(row => Bun.stripANSI(row));
			const job = `${env.theme().symbols.icon("job")} 2`;
			const detail = facts.jobGlance!.headline!.text;
			expect(rows()[0]).toContain(`${job} ${detail}`);
			columns.set(100);
			const narrow = rows();
			expect(narrow).toHaveLength(1);
			expect(narrow[0]).toContain("19.0s");
			expect(narrow[0]).toContain("feature/payment-confirmation");
			expect(narrow[0]?.trimEnd().endsWith(job)).toBe(true);
			expect(Bun.stringWidth(narrow[0] ?? "")).toBe(100);
			columns.set(120);
			expect(rows()[0]).toContain(job);
		} finally {
			dispose();
		}
	});
});

test("the draft's mode takes the brand's place, or leads a bar without one; natively the brand stays", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "unicode" }));
	const { symbols } = env.theme();
	const brand = symbols.icon("omp");
	const facts: StatusFacts = { ...corpusStatusFacts(), draft: { kind: "btw" } };
	const keys = (leftSegments: StatusLineSegmentId[]) =>
		statusSegs({ preset: "custom", leftSegments, rightSegments: [] }, facts).map(seg => seg.key);
	expect(keys(["model", "pi"])).toEqual(["model", "pi"]);
	expect(keys(["model", "path"])).toEqual(["draft", "model", "path"]);

	createRoot(dispose => {
		try {
			const shown = signal(facts);
			const line = (leftSegments: StatusLineSegmentId[]) => {
				const { preview } = createStatusLine({
					settings: () => ({ preset: "custom", leftSegments, rightSegments: [] }),
					facts: shown,
					placement: () => ({ bar: "full", gap: false, autocomplete: false }),
				});
				const bar = preview(undefined);
				return () => paintNode(env, bar, 60).rows[0] ?? "";
			};
			const raw = line(["pi", "model"]);
			const row = () => Bun.stripANSI(raw());
			const unbranded = line(["model"]);
			expect(row()).toMatch(/^ ?btw\W+Opus/);
			expect(Bun.stripANSI(unbranded())).toMatch(/^ ?btw\W+Opus/);
			shown.set({ ...facts, draft: { kind: "tangent", id: "a1b2" } });
			expect(row()).toMatch(/^ ?⑂ a1b2\W+Opus/);
			shown.set({ ...facts, draft: undefined });
			expect(row().trimStart().startsWith(brand)).toBe(true);
			expect(Bun.stripANSI(unbranded())).toMatch(/^\W*Opus/);

			// Shells show their language's icon; a run kept from the model (`!!`, `$$`) is dimmed.
			const dimmed = (glyph: string) => raw().includes(`\x1b[2m${glyph}`);
			shown.set({ ...facts, draft: { kind: "python" } });
			expect(row().trimStart().startsWith(symbols.langIcon("python"))).toBe(true);
			expect(dimmed(symbols.langIcon("python"))).toBe(false);
			shown.set({ ...facts, draft: { kind: "bash", excluded: true } });
			expect(row().trimStart().startsWith(symbols.langIcon("bash"))).toBe(true);
			expect(dimmed(symbols.langIcon("bash"))).toBe(true);

			// Tern buds the composer's mode chip instead: its brand stays.
			setNativeRenderingForTest(true);
			try {
				expect(
					Bun.stripANSI(line(["pi", "model"])())
						.trimStart()
						.startsWith(brand),
				).toBe(true);
				expect(keys(["model", "path"])).toEqual(["model", "path"]);
			} finally {
				setNativeRenderingForTest(false);
			}
		} finally {
			dispose();
		}
	});
});

test("the brand hides the profile when its segment opts out", () => {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "nerd" }));
	const facts = { ...corpusStatusFacts(), profile: "work" };
	const base: StatusLineSettings = { preset: "custom", leftSegments: ["pi"], rightSegments: [] };
	createRoot(dispose => {
		try {
			const settings = signal(base);
			const { preview } = createStatusLine({
				settings,
				facts: () => facts,
				placement: () => ({ bar: "full", gap: false, autocomplete: false }),
			});
			const bar = preview(undefined);
			const brand = env.theme().symbols.icon("omp");
			expect(paintNode(env, bar, 40).rows.map(row => Bun.stripANSI(row).trim())).toEqual([`${brand}-work`]);
			settings.set({ ...base, segmentOptions: { pi: { showProfile: false } } });
			expect(paintNode(env, bar, 40).rows.map(row => Bun.stripANSI(row).trim())).toEqual([brand]);
		} finally {
			dispose();
		}
	});
});
