import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { InteractiveModeInitOptions } from "@oh-my-pi/pi-coding-agent/modes/types";

/**
 * Initialize `mode` and wait for its deferred startup background.
 *
 * `init()` schedules the status prediction, tiny-title prewarm, autocomplete
 * warmup and deferred status reads behind a quiet-window timer (the host-owned
 * `startupBackgroundWork` runs in that same pass). Tests asserting on those
 * side effects must wait for the pass instead of assuming `init()` performed
 * them synchronously. The extra immediate lets the whole background pass — and
 * any immediates it queued — finish before the waiter resumes.
 */
export async function initWithStartupBackground(
	mode: InteractiveMode,
	options: InteractiveModeInitOptions = {},
): Promise<void> {
	const ran = Promise.withResolvers<void>();
	await mode.init({ ...options, startupBackgroundWork: () => setImmediate(ran.resolve) });
	await ran.promise;
}
