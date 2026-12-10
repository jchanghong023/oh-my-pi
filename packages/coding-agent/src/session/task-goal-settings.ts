/**
 * `/task-goal` supervision settings.
 *
 * Config-file knobs only: the command's `config` dialog renders exactly these
 * three values, so the global settings panel does not also list them.
 * Values are non-negative integers bounded to what the review timer can honor.
 */
import { register } from "../config/registry";
import type { Settings } from "../config/settings";
import type { TaskGoalConfig } from "./task-goal";

/** Defaults for the three review knobs. */
export const TASK_GOAL_REVIEW_COUNT_DEFAULT = 2;
export const TASK_GOAL_INTERVAL_SECONDS_DEFAULT = 30;
export const TASK_GOAL_MAX_RETRIES_DEFAULT = 1;
/** Extra review passes after the first acceptance. */
export const TASK_GOAL_REVIEW_COUNT_MAX = 10;
/** Seconds between review passes; 0 starts the next review as soon as the session is idle. */
export const TASK_GOAL_INTERVAL_SECONDS_MAX = 86_400;
/** Model calls one review may spend before it settles as pending. */
export const TASK_GOAL_MAX_RETRIES_MAX = 10;

function boundedInteger(id: string, raw: unknown, max: number): number {
	if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 0) {
		throw new Error(`${id} must be a non-negative integer`);
	}
	if (raw > max) throw new Error(`${id} must be at most ${max}`);
	return raw;
}

export const cfgTaskGoalReviewCount = register({
	id: "taskGoal.reviewCount",
	type: "number",
	default: TASK_GOAL_REVIEW_COUNT_DEFAULT,
	validate: raw => {
		if (raw !== undefined && raw !== null) boundedInteger("taskGoal.reviewCount", raw, TASK_GOAL_REVIEW_COUNT_MAX);
	},
	normalize: raw =>
		raw === undefined || raw === null
			? TASK_GOAL_REVIEW_COUNT_DEFAULT
			: boundedInteger("taskGoal.reviewCount", raw, TASK_GOAL_REVIEW_COUNT_MAX),
});

export const cfgTaskGoalIntervalSeconds = register({
	id: "taskGoal.intervalSeconds",
	type: "number",
	default: TASK_GOAL_INTERVAL_SECONDS_DEFAULT,
	validate: raw => {
		if (raw !== undefined && raw !== null) {
			boundedInteger("taskGoal.intervalSeconds", raw, TASK_GOAL_INTERVAL_SECONDS_MAX);
		}
	},
	normalize: raw =>
		raw === undefined || raw === null
			? TASK_GOAL_INTERVAL_SECONDS_DEFAULT
			: boundedInteger("taskGoal.intervalSeconds", raw, TASK_GOAL_INTERVAL_SECONDS_MAX),
});

export const cfgTaskGoalMaxRetries = register({
	id: "taskGoal.maxRetries",
	type: "number",
	default: TASK_GOAL_MAX_RETRIES_DEFAULT,
	validate: raw => {
		if (raw !== undefined && raw !== null) boundedInteger("taskGoal.maxRetries", raw, TASK_GOAL_MAX_RETRIES_MAX);
	},
	normalize: raw =>
		raw === undefined || raw === null
			? TASK_GOAL_MAX_RETRIES_DEFAULT
			: boundedInteger("taskGoal.maxRetries", raw, TASK_GOAL_MAX_RETRIES_MAX),
});

function clampInteger(value: number | undefined, fallback: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(0, Math.floor(value)));
}

/** The three review knobs as the supervisor reads them, clamped to timer-safe bounds. */
export function readTaskGoalConfig(settings: Settings): TaskGoalConfig {
	return {
		reviewCount: clampInteger(
			cfgTaskGoalReviewCount.get(settings),
			TASK_GOAL_REVIEW_COUNT_DEFAULT,
			TASK_GOAL_REVIEW_COUNT_MAX,
		),
		intervalSeconds: clampInteger(
			cfgTaskGoalIntervalSeconds.get(settings),
			TASK_GOAL_INTERVAL_SECONDS_DEFAULT,
			TASK_GOAL_INTERVAL_SECONDS_MAX,
		),
		maxRetries: clampInteger(
			cfgTaskGoalMaxRetries.get(settings),
			TASK_GOAL_MAX_RETRIES_DEFAULT,
			TASK_GOAL_MAX_RETRIES_MAX,
		),
	};
}
