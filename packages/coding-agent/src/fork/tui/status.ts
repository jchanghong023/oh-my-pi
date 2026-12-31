import type { StatusLineSegmentId } from "../../config/status-line-schema";
import type { StatusLineSettings } from "../../modes/view-model/status-line/types";
import { effectiveStatusSettings } from "../../ui/status/segments";

export function hiddenAt(id: StatusLineSegmentId, width: number | undefined): boolean {
	if (!width || width >= 120) return false;
	if (id === "token_rate" || id === "cache_hit") return true;
	if (id === "path" || id === "time_spent") return width < 80;
	return width < 60 && (id === "mode" || id === "git" || id === "subagents");
}

/** Only the default composer layout adapts the configured segments and model. */
export function statusLayout(settings: StatusLineSettings, columns?: () => number | undefined) {
	const width = (settings.preset ?? "default") === "default" ? columns?.() : undefined;
	const compact = width !== undefined && width < 120;
	const effective = effectiveStatusSettings(settings);
	if (width && compact) {
		const configured = settings.segmentOptions?.model;
		// Preset resolution owns a fresh options object; never change the saved settings.
		effective.segmentOptions.model ??= {};
		const model = effective.segmentOptions.model;
		if (width < 60 && !settings.compactThinkingLevel && configured?.showThinkingLevel === undefined) {
			model.showThinkingLevel = false;
		}
		if (configured?.display === undefined && configured?.showProvider === undefined) {
			model.maxLength ??= Math.max(6, Math.floor(width / 3));
		}
	}
	return {
		effective,
		width,
		look: {
			compact,
			compactDefaults: width !== undefined,
			separator: effective.separator ?? ("powerline-thin" as const),
		},
	};
}

/** Direct callers also use compact drop priorities, without changing the segment list. */
export function leftPriority(id: StatusLineSegmentId, width: number | undefined, fallback: number): number {
	if (width !== undefined && width < 120) {
		if (id === "subagents" || id === "collab" || id === "stream") return 1;
		if (id === "git") return 1.5; // An overlong branch yields before context and elapsed time.
	}
	return fallback;
}
