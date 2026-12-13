/**
 * Numbered-room collaboration for trusted isolated intranets.
 *
 * A host registers its freshly generated room id and room secret under a short
 * room number at the knowledge-base service; guests look that number up and
 * then connect directly to the service's WebSocket relay. Both calls are plain
 * HTTP and the WebSocket is plain `ws://`, so only this command may use the
 * intranet address: the service is reachable solely on the trusted network and
 * never on the public internet. Room payloads stay sealed by the room key.
 *
 * Address selection follows the company-intranet truth: `OMP_OFFLINE` targets
 * the company service, every other launch targets the local relay address.
 */
import { request } from "node:http";
import { isCompanyOffline } from "@oh-my-pi/pi-utils";
import { ROOM_KEY_BYTES, WRITE_TOKEN_BYTES } from "@oh-my-pi/pi-wire";
import type { ParsedCollabLink } from "./protocol";

const COMPANY_HOST = "10.239.93.104";
const LOCAL_HOST = "127.0.0.1";
const PORT = 9333;
const REQUEST_TIMEOUT_MS = 5_000;
/**
 * How long a number this process closed may still read as occupied: the
 * service releases it from its own close handler, which is asynchronous.
 */
const RELEASED_NUMBER_GRACE_MS = 1_500;
const RELEASE_RECHECK_MS = 50;
const ROOM_NUMBER_MAX_LENGTH = 64;
const ROOM_SECRET_BASE64_LENGTH = Math.ceil(((ROOM_KEY_BYTES + WRITE_TOKEN_BYTES) * 4) / 3);
/** `join` and `stop` are command verbs, so a room number may not shadow them. */
const RESERVED_ROOM_NUMBERS: ReadonlySet<string> = new Set(["join", "stop"]);

const ROOM_NUMBER_RE = /^[A-Za-z0-9_-]{1,64}$/;
const ROOM_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;
const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

/** A numbered-room failure whose message is safe to show to the operator. */
export class NumberedRoomError extends Error {}

/** Numbers this process closed, with the time until which the service may still hold them. */
const recentlyReleasedNumbers = new Map<string, number>();

/**
 * Record that this process's own room close released `roomNumber`. Only a
 * successor claim of one of these numbers may outlast the service's close
 * handler; a number this process never held is reported occupied at once.
 */
export function noteNumberedRoomReleased(roomNumber: string): void {
	const now = Date.now();
	for (const [number, until] of recentlyReleasedNumbers) if (until <= now) recentlyReleasedNumbers.delete(number);
	const expiresAt = now + RELEASED_NUMBER_GRACE_MS;
	recentlyReleasedNumbers.set(roomNumber, expiresAt);
	// Reclaim the record even when the number is never reused; a re-noted number
	// replaces `expiresAt`, so an older timer cannot drop the newer record.
	setTimeout(() => {
		if (recentlyReleasedNumbers.get(roomNumber) === expiresAt) recentlyReleasedNumbers.delete(roomNumber);
	}, RELEASED_NUMBER_GRACE_MS).unref();
}

/**
 * A room number is a short identifier, not a credential: case and leading zeros
 * are preserved so the number a host announces is the number a guest types.
 */
export function isCollab2RoomNumber(value: string): boolean {
	return value.length <= ROOM_NUMBER_MAX_LENGTH && ROOM_NUMBER_RE.test(value) && !RESERVED_ROOM_NUMBERS.has(value);
}

function assertHost(value: string): string {
	const host = value.trim();
	if (!HOSTNAME_RE.test(host) || host.includes("..")) {
		throw new NumberedRoomError("Collab2 service address is unavailable");
	}
	return host;
}

/** Host of the trusted-network service, chosen by the deployment mode. */
function numberedRoomHost(): string {
	return assertHost(isCompanyOffline() ? COMPANY_HOST : LOCAL_HOST);
}

interface NumberedRoomResponse {
	status: number;
	body: string;
}

/**
 * Client for the intranet knowledge-base endpoint. It deliberately does not use
 * the global fetch: Bun's fetch applies environment proxies even when asked not
 * to, which would route trusted-network traffic through a public proxy.
 */
export class NumberedRoomClient {
	readonly #host: string;
	readonly #authority: string;

	constructor(host = numberedRoomHost()) {
		this.#host = assertHost(host);
		this.#authority = `${this.#host}:${PORT}`;
	}

	socketUrl(roomId: string): string {
		return `ws://${this.#authority}/r/${roomId}`;
	}

	/**
	 * Claim `roomNumber` for `roomId`. 409 is an occupied number, 404 a service
	 * that does not know this room, and anything else a rejected registration;
	 * the caller reports each distinctly and never replaces another room.
	 */
	async register(
		roomNumber: string,
		roomId: string,
		key: Uint8Array,
		token: Uint8Array,
		signal: AbortSignal,
	): Promise<void> {
		if (!isCollab2RoomNumber(roomNumber)) throw new NumberedRoomError("Invalid Collab2 room number");
		if (!ROOM_ID_RE.test(roomId)) throw new NumberedRoomError("Invalid Collab2 room id");
		if (key.byteLength !== ROOM_KEY_BYTES || token.byteLength !== WRITE_TOKEN_BYTES) {
			throw new NumberedRoomError("Invalid Collab2 room secret");
		}
		const secret = Buffer.concat([key, token]).toString("base64url");
		const releasedUntil = recentlyReleasedNumbers.get(roomNumber);
		for (;;) {
			const { status } = await this.#post("rooms", { roomNumber, roomId, secret }, signal);
			if (status === 201) {
				recentlyReleasedNumbers.delete(roomNumber);
				return;
			}
			if (status === 404) throw new NumberedRoomError("Collab2 room is unavailable");
			if (status !== 409) throw new NumberedRoomError("Collab2 registration was rejected");
			const remaining = releasedUntil === undefined ? 0 : releasedUntil - Date.now();
			if (remaining <= 0) {
				recentlyReleasedNumbers.delete(roomNumber);
				throw new NumberedRoomError("Collab2 room number is already in use");
			}
			await Bun.sleep(Math.min(RELEASE_RECHECK_MS, remaining));
			if (signal.aborted) throw new NumberedRoomError("Collab2 request cancelled");
		}
	}

	/** Resolve a room number into the host's connection details. */
	async lookup(roomNumber: string, signal: AbortSignal): Promise<ParsedCollabLink> {
		if (!isCollab2RoomNumber(roomNumber)) throw new NumberedRoomError("Invalid Collab2 room number");
		const { status, body } = await this.#post("lookup", { roomNumber }, signal);
		if (status === 404) throw new NumberedRoomError("Collab2 room is unavailable");
		if (status !== 200) throw new NumberedRoomError("Collab2 lookup was rejected");
		try {
			const data = JSON.parse(body) as { roomId?: unknown; secret?: unknown };
			if (
				typeof data.roomId === "string" &&
				ROOM_ID_RE.test(data.roomId) &&
				typeof data.secret === "string" &&
				data.secret.length === ROOM_SECRET_BASE64_LENGTH &&
				/^[A-Za-z0-9_-]+$/.test(data.secret)
			) {
				const secret = Buffer.from(data.secret, "base64url");
				if (secret.byteLength !== ROOM_KEY_BYTES + WRITE_TOKEN_BYTES) {
					throw new NumberedRoomError("Invalid Collab2 lookup response");
				}
				return {
					roomId: data.roomId,
					wsUrl: this.socketUrl(data.roomId),
					key: secret.subarray(0, ROOM_KEY_BYTES),
					writeToken: secret.subarray(ROOM_KEY_BYTES, ROOM_KEY_BYTES + WRITE_TOKEN_BYTES),
				};
			}
		} catch (err) {
			if (err instanceof NumberedRoomError) throw err;
			// Never report response content, even in a parser error.
		}
		throw new NumberedRoomError("Invalid Collab2 lookup response");
	}

	async #post(
		route: "rooms" | "lookup",
		payload: Record<string, string>,
		signal: AbortSignal,
	): Promise<NumberedRoomResponse> {
		if (signal.aborted) throw new NumberedRoomError("Collab2 request cancelled");
		const body = JSON.stringify(payload);
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const { promise, resolve, reject } = Promise.withResolvers<NumberedRoomResponse>();
		const outgoing = request(
			{
				hostname: this.#host,
				port: PORT,
				path: `/api/collab2/${route}`,
				method: "POST",
				agent: false,
				signal: AbortSignal.any([signal, timeout]),
				headers: {
					host: this.#authority,
					"content-type": "application/json",
					"content-length": Buffer.byteLength(body),
				},
			},
			async incoming => {
				const status = incoming.statusCode ?? 0;
				if (route !== "lookup" || status !== 200) {
					incoming.resume();
					resolve({ status, body: "" });
					return;
				}
				try {
					incoming.setEncoding("utf8");
					let text = "";
					for await (const chunk of incoming) {
						text += chunk;
						if (text.length > 8192) throw new NumberedRoomError("Invalid Collab2 lookup response");
					}
					resolve({ status, body: text });
				} catch (err) {
					reject(err);
				}
			},
		);
		outgoing.once("error", reject);
		outgoing.end(body);
		try {
			return await promise;
		} catch (err) {
			if (err instanceof NumberedRoomError) throw err;
			if (signal.aborted) throw new NumberedRoomError("Collab2 request cancelled");
			if (timeout.aborted) throw new NumberedRoomError("Collab2 request timed out");
			if (err instanceof Error && "code" in err && typeof err.code === "string") {
				throw new NumberedRoomError("Collab2 service is unavailable");
			}
			throw new NumberedRoomError("Collab2 server did not return a valid response");
		}
	}
}
