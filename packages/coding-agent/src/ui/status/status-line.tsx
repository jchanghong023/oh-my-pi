/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The status line: a `status` bar (`omp.status`) of the configured segments
 * — preset or custom, each a `seg` keyed by its id with its side and drop
 * priority — and the extension statuses under it (`omp.status.hook`), in an
 * `omp.status.panel` column.
 *
 * Drop order follows the bar's terminal behaviour: the right group yields
 * before the left, each from its outer end; the session title truncates
 * before anything on its side drops and the path before anything on its own
 * (both down to 8 cells), and each of them drops last on its side. Background
 * jobs appear before the configured right group.
 *
 * Terminal look: `src/ui/styles/status/status-line.ts`.
 */
import {
	type Accessor,
	computed,
	For,
	Index,
	type JSXNode,
	nativeRendering,
	Show,
	type UiNode,
} from "@oh-my-pi/pi-tui";
import type { PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { sparkline } from "@oh-my-pi/pi-tui/term/painters/chart";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import type { TspSpan, TspTone } from "@oh-my-pi/pi-wire";
import { sanitizeHookStatusText, sanitizeStatusText } from "../../modes/view-model/chrome/shared";
import type { StatusLineSettings } from "../../modes/view-model/status-line/types";
import type { ContextLineMode, StatusLineSegmentId, StatusLineSeparatorStyle } from "../../config/status-line-schema";
import type { JobWidgetSparkBlock, JobWidgetView } from "../../tools/details/job-widget";
import type { ComposerShape, ComposerStatusSource, StatusAttachment } from "../styles/composer/shapes";
import { jobWidgetGlance, plainLine, toneColor } from "../tools/jobs/widget";
import "../styles/status";
import type { StatusFacts, StatusPlacement } from "./facts";
import { keyedItems } from "./keyed-items";
import type { LookPiece, SegLook } from "./look";
import { draftModeView, effectiveStatusSettings, type SegMotion, segmentView } from "./segments";

/** One `seg` of the bar. */
export interface StatusSeg {
	readonly key: string;
	readonly side: "left" | "right";
	readonly priority: number;
	/** Narrowest the terminal cuts it to (cells); undefined: it never shrinks. */
	readonly min?: number;
	readonly spans: TspSpan[];
	readonly icon?: string;
	readonly tone?: TspTone;
	readonly title?: string;
	readonly motion?: SegMotion;
	readonly look: SegLook;
}

/** Cells the path and the session title shrink to before they drop. */
const ELASTIC_MIN = 8;

/** Terminal look facts of the panel. */
export type StatusPanelLook = {
	readonly placement: StatusPlacement;
};

/** Terminal look facts of an extension status row. */
export type StatusHookLook = {
	/** The status with its SGR kept. */
	readonly ansi: string;
};

/** The bar's segments, in order, for `settings` over `facts`. */
export function statusSegs(settings: StatusLineSettings, facts: StatusFacts, compactColumns?: number): StatusSeg[] {
	const effective = effectiveStatusSettings(settings);
	const taskGoalStatus = facts.taskGoalStatus ? sanitizeStatusText(facts.taskGoalStatus) : "";
	const collect = (ids: readonly StatusLineSegmentId[]) =>
		ids.flatMap(id => {
			const segView = segmentView(id, facts, effective);
			return segView ? [{ id, view: segView }] : [];
		});
	const left = collect(effective.leftSegments);
	const right = collect(effective.rightSegments);
	const badges: StatusSeg[] = [];
	if (facts.jobs > 0) {
		const count = `${facts.jobs}`;
		const pieces: LookPiece[] = [
			{ icon: "job", s: "statusLineSubagents" },
			{ t: count, s: "statusLineSubagents" },
		];
		const detail = facts.jobGlance ? jobGlancePieces(facts.jobGlance) : undefined;
		const optionalTail = compactColumns !== undefined ? detail : undefined;
		if (detail && !optionalTail) pieces.push(...detail);
		badges.push({
			key: "jobs",
			side: "right",
			priority: 0,
			icon: "job",
			spans: [{ t: count, s: "statusLineSubagents" }],
			...(optionalTail ? { min: 1 } : {}),
			look: { pieces, optionalTail },
		});
	}
	const rightCount = badges.length + right.length;
	const narrow = compactColumns !== undefined && compactColumns < 120;
	const out: StatusSeg[] = [];
	// The draft's mode takes the brand's place (`pi`); without the brand it leads the bar and drops last.
	if (
		facts.draft &&
		!nativeRendering() &&
		!effective.leftSegments.includes("pi") &&
		!effective.rightSegments.includes("pi")
	) {
		out.push({ key: "draft", side: "left", priority: rightCount + left.length + 3, ...draftModeView(facts.draft) });
	}
	left.forEach(({ id, view }, index) => {
		const elastic = id === "path";
		out.push({
			key: id,
			side: "left",
			priority:
				narrow && (id === "subagents" || id === "collab" || id === "stream")
					? 1
					: narrow && id === "git"
						? 1.5 // An overlong branch yields before context and elapsed time.
						: elastic
							? rightCount + left.length + 2
							: rightCount + 1 + (left.length - index),
			...(elastic ? { min: ELASTIC_MIN } : {}),
			...view,
		});
	});
	badges.forEach((seg, index) => {
		out.push({
			...seg,
			priority:
				compactColumns !== undefined && compactColumns >= 60 ? rightCount + left.length + 3 : rightCount - index,
		});
	});
	right.forEach(({ id, view }, index) => {
		const elastic = id === "session_name";
		out.push({
			key: id,
			side: "right",
			priority: elastic ? right.length + 0.5 : right.length - index,
			...(elastic ? { min: ELASTIC_MIN } : {}),
			...view,
		});
	});
	if (taskGoalStatus) {
		out.push({
			key: "task_goal",
			side: "right",
			// Lowest priority: it yields before every configured segment on a narrow bar.
			priority: 0,
			spans: [{ t: taskGoalStatus, s: "accent" }],
			look: { pieces: [{ t: taskGoalStatus, s: "accent" }] },
		});
	}
	return out;
}

/** A segment's terminal-clocked readout as its native child. */
export function SegMotionNode(props: { readonly motion: SegMotion }): JSXNode {
	const { motion } = props;
	if (motion.kind === "rate") return <rate key="rate" value={motion.value} unit={motion.unit} />;
	return <elapsed key="timer" age={motion.age} stopped={motion.stopped} format="short" />;
}

export interface StatusLineProps {
	readonly settings: Accessor<StatusLineSettings>;
	readonly facts: Accessor<StatusFacts>;
	readonly placement: Accessor<StatusPlacement>;
	readonly compactColumns?: Accessor<number | undefined>;
}

/** The status line's terminal chrome around a composer, drawn on demand. */
export interface StatusChrome {
	/** Status for the composer's top chrome (`composer.setStatus`). */
	readonly composerStatus: ComposerStatusSource;
	/** The bottom bar rows with `groups` at `width` cells (empty when nothing shows). */
	bottomBar(cx: PaintContext, groups: "full" | "left", width: number): readonly string[];
}

/** Terminal look facts of a top attachment (`omp.status.top`). */
export type StatusTopLook = {
	readonly attachment: StatusAttachment;
	readonly compact?: boolean;
	readonly compactDefaults?: boolean;
	/** The bar's segments. */
	readonly segs: readonly UiNode[];
	readonly separator: StatusLineSeparatorStyle;
	readonly transparent: boolean;
	/** How the gauge reacts to context usage (`embedded` when unset, but labels move into it only when set so). */
	readonly contextLine?: ContextLineMode;
	/** Seed of the session accent (the gauge's lit color); undefined when off or unnamed. */
	readonly accent?: string;
	readonly context: StatusFacts["context"];
	readonly autoCompact: boolean;
	readonly compaction?: StatusFacts["compaction"];
	/**
	 * A compaction is queued for the next send: the gauge marks the tokens it cuts down to (at the
	 * fill's end without a target) and dots the share it cuts.
	 */
	readonly shrink?: { readonly targetTokens?: number };
	/** Dim it all (the view is proxied at a subagent). */
	readonly faint: boolean;
};

/** Terminal look facts of a bar (`omp.status`). */
export type StatusBarLook = {
	readonly groups: "both" | "left";
	readonly compact: boolean;
	readonly compactDefaults?: boolean;
	/** The configured separator style, drawn as the plain glyph for it (`plainSeparator`). */
	readonly separator: StatusLineSeparatorStyle;
	/** Segments of another bar to draw (the chrome's bars borrow the panel's). */
	readonly segs?: readonly UiNode[];
};

/** Sparkline cells the jobs badge draws after the freshest widget's headline. */
const JOB_GLANCE_SPARK_CELLS = 8;

/** The jobs badge's glance at a widget: ` headline trend sparkline`, as the terminal draws it. */
function jobGlancePieces(view: JobWidgetView): LookPiece[] {
	const pieces: LookPiece[] = [];
	const glance = jobWidgetGlance(view);
	if (glance) {
		pieces.push({ t: " " }, { t: glance.text, s: "strong" });
		if (glance.trend) pieces.push({ t: ` ${plainLine(glance.trend.text)}`, s: toneColor(glance.trend.tone) });
	}
	const spark = view.blocks.find((block): block is JobWidgetSparkBlock => block.kind === "spark");
	if (spark && spark.values.length > 0) {
		const values = spark.values.slice(-JOB_GLANCE_SPARK_CELLS);
		pieces.push(
			{ t: " " },
			{ t: sparkline(values, { min: spark.min, max: spark.max }), s: toneColor(spark.tone ?? "accent") },
		);
	}
	return pieces;
}

/**
 * The status line (see the module docs) and its chrome for the composer:
 * the top attachment the composer's shape asks for, and the bottom bar.
 */
export function createStatusLine(props: StatusLineProps): {
	readonly panel: JSXNode;
	readonly chrome: StatusChrome;
	/** The bar as a shape shows it: in its top `attachment`, or the full standalone bar without one. */
	preview(attachment: StatusAttachment | undefined): UiNode;
} {
	const compactDefaults = computed(() =>
		(props.settings().preset ?? "default") === "default" ? props.compactColumns?.() : undefined,
	);
	const isCompact = () => (compactDefaults() ?? Infinity) < 120;
	const segs = computed(() => {
		const width = compactDefaults();
		const settings = props.settings();
		const facts = props.facts();
		if (!width || width >= 120) return statusSegs(settings, facts, width);
		const options = settings.segmentOptions;
		const model = options?.model;
		const items = statusSegs(
			{
				...settings,
				segmentOptions: {
					...options,
					model: {
						...model,
						...(width < 60 && !settings.compactThinkingLevel && model?.showThinkingLevel === undefined
							? { showThinkingLevel: false }
							: {}),
						maxLength:
							model?.maxLength ??
							(model?.display === undefined && model?.showProvider === undefined
								? Math.max(6, Math.floor(width / 3))
								: undefined),
					},
				},
			},
			facts,
			width,
		);
		return items.filter(({ key }) => {
			if (key === "token_rate" || key === "cache_hit" || key === "task_goal") return false;
			if (key === "path" || key === "time_spent") return width >= 80;
			if (key === "git" || key === "subagents" || key === "mode") return width >= 60;
			return true;
		});
	});
	const { byKey, keys } = keyedItems(segs);
	const hooks = computed(() =>
		(props.settings().showHookStatus ?? true) ? props.facts().hooks.filter(text => sanitizeStatusText(text)) : [],
	);
	let bar: UiNode | undefined;
	const barSegs = () => bar?.children() ?? [];
	const separator = (): StatusLineSeparatorStyle =>
		effectiveStatusSettings(props.settings()).separator ?? "powerline-thin";
	const top = (attachment: StatusAttachment): UiNode => {
		const look = (): StatusTopLook => {
			const settings = effectiveStatusSettings(props.settings());
			const facts = props.facts();
			return {
				attachment,
				compact: isCompact(),
				compactDefaults: compactDefaults() !== undefined,
				segs: barSegs(),
				separator: separator(),
				transparent: settings.transparent === true,
				...(settings.contextLine ? { contextLine: settings.contextLine } : {}),
				...(settings.sessionAccent !== false && facts.sessionName ? { accent: facts.sessionName } : {}),
				context: facts.context,
				autoCompact: facts.autoCompact,
				...(facts.compaction ? { compaction: facts.compaction } : {}),
				...(facts.pendingCompaction ? { shrink: facts.pendingCompaction } : {}),
				faint: facts.focusedAgentId !== undefined,
			};
		};
		return (<status role="omp.status.top" term={look} />) as UiNode;
	};
	const tops: Record<StatusAttachment, UiNode> = {
		"top-border": top("top-border"),
		"top-band": top("top-band"),
		"top-rule-chip": top("top-rule-chip"),
	};
	const bottom = (groups: StatusBarLook["groups"]): UiNode =>
		(
			<status
				role="omp.status"
				term={(): StatusBarLook => ({
					groups,
					compact: isCompact(),
					compactDefaults: compactDefaults() !== undefined,
					separator: separator(),
					segs: barSegs(),
				})}
			/>
		) as UiNode;
	const bottoms = { full: bottom("both"), left: bottom("left") };
	const chrome: StatusChrome = {
		composerStatus(cx, attachment, width) {
			const rows = cx.paint(tops[attachment], width).rows;
			const row = rows[0];
			return row
				? { content: row, width: visibleWidth(row), ...(rows.length > 1 ? { overflow: rows.slice(1) } : {}) }
				: undefined;
		},
		bottomBar: (cx, groups, width) => cx.paint(bottoms[groups], width).rows,
	};
	const panel = (
		<col role="omp.status.panel" term={(): StatusPanelLook => ({ placement: props.placement() })}>
			<status
				key="bar"
				ref={node => {
					bar = node;
				}}
				role="omp.status"
				transparent={() => props.settings().transparent === true}
				term={(): StatusBarLook => ({
					groups: props.placement().bar === "left" ? "left" : "both",
					compact: isCompact(),
					compactDefaults: compactDefaults() !== undefined,
					separator: separator(),
				})}
			>
				<For each={keys}>
					{key => {
						const seg = () => byKey().get(key);
						return (
							<seg
								key={key}
								role={`omp.status.${key}`}
								side={() => seg()?.side}
								priority={() => seg()?.priority}
								min={() => {
									const min = seg()?.min;
									return min === undefined ? undefined : { w: `${min}ch` as const };
								}}
								spans={() => seg()?.spans}
								icon={() => seg()?.icon}
								tone={() => seg()?.tone}
								title={() => seg()?.title}
								term={() => seg()?.look}
							>
								<Show when={() => seg()?.motion}>{motion => <SegMotionNode motion={motion} />}</Show>
							</seg>
						);
					}}
				</For>
			</status>
			<Show when={() => props.facts().weLinkActive}>
				<text key="welink" role="omp.status.welink" text="WeLink" wrap="none" />
			</Show>
			<Index each={hooks}>
				{(status, index) => (
					<text
						key={`hook-${index}`}
						role="omp.status.hook"
						text={() => sanitizeStatusText(status())}
						wrap="none"
						term={(): StatusHookLook => ({ ansi: sanitizeHookStatusText(status()) })}
					/>
				)}
			</Index>
		</col>
	);
	return { panel, chrome, preview: attachment => (attachment ? tops[attachment] : bottoms.full) };
}

/** Where the standalone bar goes for a composer `shape` (its top chrome takes the status through `composerStatus`). */
export function shapePlacement(shape: ComposerShape, autocomplete: boolean): StatusPlacement {
	return { bar: shape.bottomBar ?? "none", gap: shape.bottomBarGap === true, autocomplete };
}

export function StatusLine(props: StatusLineProps): JSXNode {
	return createStatusLine(props).panel;
}
