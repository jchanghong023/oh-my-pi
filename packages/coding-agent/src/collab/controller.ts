/**
 * Owns collaboration hosting for one interactive process: manual `/collab`,
 * the opt-in `collab.autoStart` policy, and room rotation when the active
 * session changes or a room ends on its own.
 *
 * Every room the relay opens for this process shares one random `instanceId`
 * and gets the next `generation`, which is what the local registry keys
 * capabilities by; a room the relay never opened gives its generation back.
 * A session change stops the current room — withdrawing its registry entry
 * and telling guests goodbye — before a replacement room for the new session
 * is started, so a card that names generation N can never reach session N+1.
 */
import { randomBytes } from "node:crypto";
import { logger } from "@oh-my-pi/pi-utils";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import type { InteractiveModeContext } from "../modes/types";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { CollabGuestLink } from "./guest";
import { CollabHost, CollabHostStoppedError, CollabRelayUnavailableError } from "./host";
import { NumberedRoomClient, NumberedRoomError } from "./numbered-room";
import type { CollabAccess } from "./registry";

import { cfgCollabAutoStart, cfgCollabRelayUrl, cfgCollabWebUrl } from "./settings";

export type CollabAutoStart = "off" | CollabAccess;

const SESSION_SWITCH_REASON =
	"session switched; prompts not shown in the conversation were not submitted. Rejoin and resend them";
/**
 * First relaunch after a room ends on its own, or after the relay was unavailable
 * for a policy launch, is immediate; repeats back off from this delay.
 */
const RELAUNCH_BACKOFF_BASE_MS = 1_000;
const RELAUNCH_BACKOFF_MAX_MS = 60_000;
/** A relaunch cause this long after the previous one counts as healthy and resets the backoff. */
const RELAUNCH_BACKOFF_RESET_MS = 5 * 60_000;

export interface CollabStartOptions {
	/** Highest access the registry may hand out for the new room. */
	access: CollabAccess;
	/** Relay override (`host[:port]` or a full URL); defaults to `collab.relayUrl`. */
	relay?: string;
}

export class CollabController {
	readonly instanceId: string;
	#ctx: InteractiveModeContext;
	#generation = 0;
	#host: CollabHost | undefined;
	#legacyStarts = 0;
	#numberedStart: AbortController | undefined;
	#numberedLookup: AbortController | undefined;
	/**
	 * Bumped whenever a numbered room is invalidated — stop, session switch,
	 * host loss, or shutdown. A start or lookup that crossed one of those must
	 * not install a room the controller no longer owns.
	 */
	#numberedEpoch = 0;
	/** Serializes stop/start sequences so a rotation never interleaves with another. */
	#ops: Promise<void> = Promise.resolve();
	/** Explicit stop invalidates launch requests, not the saved auto-start policy. */
	#stopEpoch = 0;
	/** Installed when the first room starts; a process that never hosts never subscribes. */
	#unsubscribeSessionChange: (() => void) | undefined;
	#unsubscribeSessionMove: (() => void) | undefined;
	/** Guests may drive the session only once interactive startup has finished. */
	#startupComplete = false;
	#shutdown = false;
	#shutdownWake: PromiseWithResolvers<void> | undefined;
	/**
	 * Consecutive relaunch causes — rooms that ended on their own, policy launches
	 * the relay never opened — within {@link RELAUNCH_BACKOFF_RESET_MS} of each other.
	 */
	#relaunchStreak = 0;
	#lastRelaunchCauseAt: number | undefined;
	#relaunchTimer: Timer | undefined;

	constructor(ctx: InteractiveModeContext) {
		this.#ctx = ctx;
		// 64 random bits: unique per process on one machine, short enough for `omp collab link <id>` and socket paths.
		this.instanceId = randomBytes(8).toString("hex");
	}

	/** The live room for the current session; stale or ending rooms are absent. */
	get host(): CollabHost | undefined {
		const host = this.#host;
		return host && !host.ending && host.sessionId === this.#ctx.sessionManager.getSessionId() ? host : undefined;
	}

	/** Registry generation of the most recently started room; 0 before the first. */
	get generation(): number {
		return this.#generation;
	}

	get autoStartMode(): CollabAutoStart {
		return cfgCollabAutoStart.get(this.#ctx.settings);
	}

	/**
	 * Apply `collab.autoStart` for the current session. The room object is
	 * installed synchronously so dialogs raised before the relay connects are
	 * retained for the first writer; the connection itself proceeds in the
	 * background and a failure is reported without disturbing the session. A
	 * relay that is unavailable is retried on the relaunch backoff, so hosting
	 * starts once it answers.
	 * Until {@link startupComplete} is called, guests can join and answer
	 * dialogs but cannot prompt, interrupt, or command agents.
	 */
	autoStart(): void {
		// Observe session changes from now on even when auto-start is currently
		// off: the setting is read live, so enabling it later applies to the
		// next `/new`, `/resume`, or branch without restarting omp.
		this.#observeSessionChanges();
		const access = this.autoStartMode;
		if (access === "off" || this.#shutdown || this.host || this.#ctx.collabGuest) return;
		const started = this.#launchReporting(access, this.#stopEpoch);
		this.#ops = this.#ops.then(() => started);
	}

	/** Admit hosting only for a restored local identity, preserving later stop/shutdown intent. */
	resumeAfterGuest(restoration: Promise<boolean>): void {
		if (this.#shutdown) return;
		this.#observeSessionChanges();
		const stopEpoch = this.#stopEpoch;
		const shutdown = (this.#shutdownWake ??= Promise.withResolvers<void>()).promise;
		// The guest reports restoration failures to its caller/UI. Observe them
		// here only to prevent hosting; shutdown must not await a stalled hook.
		const restored = Promise.race([restoration.catch(() => false), shutdown]);
		this.#ops = this.#ops.then(async () => {
			if ((await restored) !== true) return;
			if (this.#shutdown || stopEpoch !== this.#stopEpoch || this.host || this.#ctx.collabGuest) return;
			const access = this.autoStartMode;
			if (access !== "off") await this.#launchReporting(access, stopEpoch);
		});
	}

	/**
	 * Interactive startup (extension hooks, mode reconciliation) has finished:
	 * from now on guests in any room of this process may drive the session.
	 */
	startupComplete(): void {
		this.#startupComplete = true;
	}

	#observeSessionChanges(): void {
		this.#unsubscribeSessionChange ??= this.#ctx.session.registerSessionChangeCallback(() =>
			this.#onSessionChanged(),
		);
		// A write that finds the session file open in another omp process (or
		// replaced/contested on disk) moves the session to a sibling file under a
		// new id without an AgentSession transition; rotate the room for it too.
		// Moves replayed at subscription predate every room this controller hosts.
		if (this.#unsubscribeSessionMove) return;
		let live = false;
		this.#unsubscribeSessionMove = this.#ctx.sessionManager.onPersistenceNotice(() => {
			if (live) this.#onSessionChanged();
		});
		live = true;
	}

	/**
	 * Start (or reuse) a room for `/collab`. A live room already granting at
	 * least the requested access is reused; a view-only room is replaced when
	 * control is requested.
	 */
	async start(options: CollabStartOptions): Promise<CollabHost> {
		if (this.#shutdown) throw new CollabHostStoppedError("collab controller shut down");
		if (this.#ctx.collabGuest) throw new CollabHostStoppedError("collab guest owns the session");
		const existing = this.host;
		if (this.#host?.numberedRoom && !this.#host.ending) {
			throw new CollabHostStoppedError("Stop the Collab2 room first (/collab2 stop)");
		}
		if (existing && (existing.access === "control" || options.access === "view")) return existing;
		const stopEpoch = this.#stopEpoch;
		this.#legacyStarts++;
		// Abort an in-flight or stale room before queuing behind its startup.
		const stopping =
			this.#host && this.#stopHost(this.#host, existing ? "restarting with control access" : SESSION_SWITCH_REASON);
		const started = this.#ops.then(async () => {
			await stopping;
			if (this.#shutdown) throw new CollabHostStoppedError("collab controller shut down");
			if (stopEpoch !== this.#stopEpoch) throw new CollabHostStoppedError("collab controller stopped");
			// A preceding manual start or rotation may have installed a room while
			// this request waited. Reuse or upgrade it rather than racing its launch.
			const current = this.host;
			if (current?.numberedRoom) throw new CollabHostStoppedError("Stop the Collab2 room first (/collab2 stop)");
			if (current && (current.access === "control" || options.access === "view")) return current;
			if (current) await this.#stopHost(current, "restarting with control access");
			return this.#launch(options.access, stopEpoch, options.relay);
		});
		const settled = started.finally(() => {
			this.#legacyStarts--;
		});
		// Report manual failures to the caller without poisoning later rotations.
		this.#ops = settled.then(
			() => {},
			() => {},
		);
		return settled;
	}

	#assertNumberedRoomAvailable(): void {
		if (this.#shutdown || this.#ctx.session.isSessionTransitioning) {
			throw new NumberedRoomError("The local session is changing or shutting down");
		}
		if (this.#ctx.collabGuest) throw new NumberedRoomError("Already in a collab session (/leave first)");
		if ((this.#host && !this.#host.stopped) || this.#legacyStarts > 0)
			throw new NumberedRoomError("Already hosting or starting a collab session");
	}

	/**
	 * Claim `roomNumber` for this session. Success is reported only after the
	 * service accepted the registration; a start invalidated while connecting or
	 * registering never leaves a room behind.
	 */
	async startNumberedRoom(roomNumber: string): Promise<CollabHost> {
		this.#assertNumberedRoomAvailable();
		if (this.#numberedStart || this.#numberedLookup) throw new NumberedRoomError("Collab2 is already starting");
		const client = new NumberedRoomClient();
		this.#observeSessionChanges();
		const start = new AbortController();
		this.#numberedStart = start;
		const stopEpoch = this.#stopEpoch;
		const epoch = this.#numberedEpoch;
		const claim = {
			client,
			roomNumber,
			isCurrent: () => !start.signal.aborted && epoch === this.#numberedEpoch,
		};
		const started = this.#ops.then(async () => {
			if (!claim.isCurrent()) throw new NumberedRoomError("Collab2 start was cancelled");
			this.#assertNumberedRoomAvailable();
			return this.#launch("control", stopEpoch, undefined, claim);
		});
		this.#ops = started.then(
			() => {},
			() => {},
		);
		try {
			const host = await started;
			// A stop, session switch, or host loss during the claim owns the
			// invalidation: release the late room instead of reporting it open.
			if (epoch !== this.#numberedEpoch || start.signal.aborted || this.#host !== host) {
				await this.#stopHost(host, "Collab2 start was cancelled");
				throw new NumberedRoomError("Collab2 start was cancelled");
			}
			return host;
		} finally {
			if (this.#numberedStart === start) this.#numberedStart = undefined;
		}
	}

	/**
	 * Resolve a room number and enter it as a writer. The lookup is cancelled by
	 * `/leave`, stop, a session change, or shutdown; a response that arrives after
	 * any of those — or after the controller generation advanced — is discarded.
	 */
	async joinNumberedRoom(roomNumber: string): Promise<void> {
		this.#assertNumberedRoomAvailable();
		if (this.#numberedStart || this.#numberedLookup) throw new NumberedRoomError("Collab2 is already starting");
		const client = new NumberedRoomClient();
		this.#observeSessionChanges();
		const lookup = new AbortController();
		this.#numberedLookup = lookup;
		const sessionId = this.#ctx.sessionManager.getSessionId();
		const epoch = this.#numberedEpoch;
		const generation = this.#generation;
		try {
			const room = await client.lookup(roomNumber, lookup.signal);
			const host = this.#host;
			if (host?.stopped) await this.#stopHost(host, "joining another session");
			if (
				lookup.signal.aborted ||
				epoch !== this.#numberedEpoch ||
				generation !== this.#generation ||
				sessionId !== this.#ctx.sessionManager.getSessionId()
			) {
				throw new NumberedRoomError("Collab2 lookup was cancelled");
			}
			// Recheck and claim synchronously after lookup: it does not reserve the
			// active session against legacy collaboration or session transitions.
			this.#assertNumberedRoomAvailable();
			this.#numberedLookup = undefined;
			await new CollabGuestLink(this.#ctx).joinNumberedRoom(room);
		} finally {
			if (this.#numberedLookup === lookup) this.#numberedLookup = undefined;
		}
	}

	/** Stop only this controller's numbered room, never a `/collab` room. */
	async stopNumberedRoom(): Promise<boolean> {
		const start = this.#numberedStart;
		start?.abort();
		const host = this.#host;
		if (!host?.numberedRoom) {
			if (!start) return false;
			this.#numberedEpoch++;
			return true;
		}
		this.#numberedEpoch++;
		await this.#stopHost(host, "host stopped");
		return true;
	}

	/** Cancel pending launches and stop the current room, including a stop already in flight. */
	async stop(reason: string): Promise<void> {
		this.#stopEpoch++;
		this.#numberedEpoch++;
		this.#numberedLookup?.abort();
		if (this.#host) await this.#stopHost(this.#host, reason);
	}

	async #stopHost(host: CollabHost, reason: string): Promise<void> {
		try {
			await host.stop(reason);
		} finally {
			// A completed teardown may reject on its final UI update. Do not
			// make every later operation await that same cached rejection.
			if (host.stopped && this.#host === host) this.#host = undefined;
		}
	}

	/** Resolves once no stop/start sequence is in flight. */
	idle(): Promise<void> {
		return this.#ops;
	}

	/** Stop hosting for good; no further rooms are started for this process. */
	async shutdown(reason: string): Promise<void> {
		this.#shutdown = true;
		this.#numberedEpoch++;
		this.#numberedStart?.abort();
		this.#numberedLookup?.abort();
		this.#shutdownWake?.resolve();
		clearTimeout(this.#relaunchTimer);
		this.#relaunchTimer = undefined;
		this.#unsubscribeSessionChange?.();
		this.#unsubscribeSessionChange = undefined;
		this.#unsubscribeSessionMove?.();
		this.#unsubscribeSessionMove = undefined;
		// Stop before draining the chain: a room still connecting is aborted at
		// once instead of holding shutdown for the relay connect timeout.
		await this.stop(reason);
		await this.#ops;
	}

	#resolveRelayUrl(relay?: string): string {
		const input = relay?.trim() || cfgCollabRelayUrl.get(this.#ctx.settings) || "";
		if (!input) {
			throw new Error(
				"No relay configured. Set collab.relayUrl in /settings or pass one: /collab relay.example.com",
			);
		}
		// Scheme-less relay args default to wss (ws:// must be spelled out for localhost).
		return input.includes("://") ? input : `wss://${input}`;
	}

	/**
	 * Install the next room synchronously at ordinary startup so early dialogs
	 * can be retained. During a session transition, wait for its final identity
	 * and state first. Connect only after the previous room is fully gone.
	 */
	async #launch(
		access: CollabAccess,
		stopEpoch: number,
		relay?: string,
		numberedRoom?: { client: NumberedRoomClient; roomNumber: string; isCurrent?: () => boolean },
	): Promise<CollabHost> {
		const claimStillCurrent = (): void => {
			if (numberedRoom?.isCurrent && !numberedRoom.isCurrent()) {
				throw new NumberedRoomError("Collab2 start was cancelled");
			}
		};
		if (this.#shutdown) throw new CollabHostStoppedError("collab controller shut down");
		if (stopEpoch !== this.#stopEpoch) throw new CollabHostStoppedError("collab controller stopped");
		// Identity cleanup callbacks can precede awaited hooks and message replacement.
		// Pin and expose only the session left after commit or rollback.
		if (this.#ctx.session.isSessionTransitioning) {
			const shutdown = (this.#shutdownWake ??= Promise.withResolvers<void>()).promise;
			await Promise.race([this.#ctx.session.waitForSessionTransition(), shutdown]);
		}
		// A numbered claim stopped or invalidated while waiting owns the outcome.
		claimStillCurrent();
		// Manual upgrades may reach this after awaiting the old room's stop.
		// Shutdown or an explicit stop may have overtaken either wait.
		if (this.#shutdown) throw new CollabHostStoppedError("collab controller shut down");
		if (stopEpoch !== this.#stopEpoch) throw new CollabHostStoppedError("collab controller stopped");
		if (this.#ctx.collabGuest) throw new CollabHostStoppedError("collab guest owns the session");
		const relayUrl = numberedRoom ? "" : this.#resolveRelayUrl(relay);
		const webUrl = numberedRoom ? "" : cfgCollabWebUrl.get(this.#ctx.settings) || "";
		this.#observeSessionChanges();
		const previous = this.#host;
		const host: CollabHost = new CollabHost(this.#ctx, {
			instanceId: this.instanceId,
			generation: ++this.#generation,
			access,
			numberedRoom,
			guestActionsReady: () => this.#startupComplete && !this.#ctx.session.isSessionTransitioning,
			onEnded: () => this.#onHostEnded(host),
		});
		this.#host = host;
		this.#ctx.collabHost = host;
		try {
			// A previous room may still be withdrawing subscriptions and registry
			// state after a fatal close. Finish that before installing new taps.
			if (previous) await this.#stopHost(previous, "replaced");
			claimStillCurrent();
			await host.start(relayUrl, webUrl);
		} catch (err) {
			if (numberedRoom) await this.#stopHost(host, "Collab2 startup failed");
			if (this.#host === host) this.#host = undefined;
			if (this.#ctx.collabHost === host) this.#ctx.collabHost = undefined;
			// No guest or registry reader ever saw this room, so its successor takes
			// its generation: a recovered process still publishes generation 1 first.
			if (err instanceof CollabRelayUnavailableError && this.#generation === host.generation) this.#generation--;
			throw err;
		}
		return host;
	}

	/**
	 * Background start: a failure is logged and shown, never thrown. A room
	 * that this controller (or `/collab stop`) deliberately stopped while it
	 * was still connecting — session switch, access upgrade, shutdown — is not
	 * a failure; its replacement, if any, is already on its way. A relay that
	 * never opened the room (unreachable, connect timeout) is retried on the
	 * relaunch backoff; any other failure waits for the next session change or
	 * `/collab`.
	 */
	async #launchReporting(access: CollabAccess, stopEpoch: number): Promise<void> {
		try {
			await this.#launch(access, stopEpoch);
		} catch (err) {
			this.#reportFailure(err);
			if (!this.#shutdown && err instanceof CollabRelayUnavailableError) this.#scheduleRelaunch(stopEpoch);
		}
	}

	#reportFailure(err: unknown): void {
		if (this.#shutdown || err instanceof CollabHostStoppedError) return;
		logger.warn("Collab auto-start failed", { error: String(err) });
		const message = sanitizeDisplayLine(err instanceof Error ? err.message : String(err));
		this.#ctx.showStatus(truncateToWidth(`Collab auto-start failed: ${message}`, TRUNCATE_LENGTHS.LINE), {
			dim: true,
		});
	}

	/**
	 * The session this process drives changed identity (new, resume, fork,
	 * branch, or a move to a sibling file). The old room is already inert —
	 * the host refuses frames and queries for a session it never shared — so
	 * stop it, then apply the auto-start policy to the new session.
	 */
	#onSessionChanged(): void {
		this.#numberedEpoch++;
		this.#numberedStart?.abort();
		this.#numberedLookup?.abort();
		const previous = this.#host;
		if (this.host) return;
		// Stop synchronously so a room still connecting is aborted now rather than
		// after the queued start settles; the chain then waits for that stop.
		this.#reapplyAutoStart(previous && this.#stopHost(previous, SESSION_SWITCH_REASON));
	}

	/**
	 * The relay ended the current room without `stop()` (fatal close, e.g. send
	 * backlog). The policy still applies to this session, so host a successor;
	 * `#launch` waits for the ended room to finish withdrawing first.
	 */
	#onHostEnded(host: CollabHost): void {
		if (host !== this.#host) return;
		if (host.numberedRoom) {
			// A closed number is invalid and is never re-registered automatically;
			// the host reopens it manually.
			this.#numberedEpoch++;
			this.#host = undefined;
			return;
		}
		this.#scheduleRelaunch(this.#stopEpoch);
	}

	/**
	 * Re-apply the policy after a room ended on its own or the relay never opened
	 * a policy launch. Causes that keep repeating back off exponentially so a
	 * persistently failing relay cannot spin; `/collab`, a session change,
	 * `/collab stop`, or shutdown during the wait take precedence over the
	 * delayed relaunch.
	 */
	#scheduleRelaunch(stopEpoch: number): void {
		const now = Date.now();
		const repeated =
			this.#lastRelaunchCauseAt !== undefined && now - this.#lastRelaunchCauseAt < RELAUNCH_BACKOFF_RESET_MS;
		this.#relaunchStreak = repeated ? this.#relaunchStreak + 1 : 0;
		this.#lastRelaunchCauseAt = now;
		if (this.#relaunchStreak === 0) {
			this.#reapplyAutoStart(undefined, stopEpoch);
			return;
		}
		const delay = Math.min(RELAUNCH_BACKOFF_BASE_MS * 2 ** (this.#relaunchStreak - 1), RELAUNCH_BACKOFF_MAX_MS);
		clearTimeout(this.#relaunchTimer);
		this.#relaunchTimer = setTimeout(() => {
			this.#relaunchTimer = undefined;
			this.#reapplyAutoStart(undefined, stopEpoch);
		}, delay);
	}

	/**
	 * Queue a policy launch for the current session once `stopping` settles,
	 * unless shutdown, a stop after `stopEpoch` was taken, a live room, or a
	 * guest intervened.
	 */
	#reapplyAutoStart(stopping: Promise<void> | undefined, stopEpoch = this.#stopEpoch): void {
		this.#ops = this.#ops
			.then(async () => {
				await stopping;
				if (this.#shutdown || stopEpoch !== this.#stopEpoch || this.host || this.#ctx.collabGuest) return;
				const access = this.autoStartMode;
				if (access !== "off") await this.#launchReporting(access, stopEpoch);
			})
			.catch(err => this.#reportFailure(err));
	}
}
