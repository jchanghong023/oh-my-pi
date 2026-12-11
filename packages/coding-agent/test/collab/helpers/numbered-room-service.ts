import { rewriteEnvelopePeer, unpackEnvelope } from "@oh-my-pi/pi-wire";

// The non-company client deliberately uses this fixed endpoint. Fail to bind
// rather than borrowing a service already running on the machine.
const endpoint = { hostname: "127.0.0.1", port: 9333 };
const roomPath = /^\/r\/([A-Za-z0-9_-]{10,64})$/;

type Socket = Bun.ServerWebSocket<{ id: string; role: "host" | "guest"; peer: number }>;
interface Room {
	host: Socket;
	guests: Map<number, Socket>;
	nextPeer: number;
	claim?: { number: string; secret: string };
}

/**
 * Offline numbered-room HTTP registry and opaque WebSocket relay.
 * `hostCloseDelayMs` postpones releasing a closed host's room and number, to
 * emulate a service that has not yet processed the disconnect.
 */
export function startNumberedRoomService(options: { hostCloseDelayMs?: number } = {}) {
	const hostCloseDelayMs = options.hostCloseDelayMs ?? 0;
	const rooms = new Map<string, Room>();
	const numbers = new Map<string, Room>();
	const server = Bun.serve({
		...endpoint,
		async fetch(req, server) {
			const url = new URL(req.url);
			const id = roomPath.exec(url.pathname)?.[1];
			const role = url.searchParams.get("role");
			if (req.method === "GET" && id && (role === "host" || role === "guest")) {
				if (server.upgrade(req, { data: { id, role, peer: 0 } })) return;
				return new Response(null, { status: 426 });
			}
			const registering = url.pathname === "/api/collab2/rooms";
			if (req.method !== "POST" || (!registering && url.pathname !== "/api/collab2/lookup")) {
				return new Response(null, { status: 404 });
			}
			const body = (await req.json()) as { roomNumber: string; roomId?: string; secret?: string };
			if (!registering) {
				const room = numbers.get(body.roomNumber);
				if (!room?.claim) return new Response(null, { status: 404 });
				return Response.json({ roomId: room.host.data.id, secret: room.claim.secret });
			}
			const room = body.roomId === undefined ? undefined : rooms.get(body.roomId);
			if (!room) return new Response(null, { status: 404 });
			if (room.claim || numbers.has(body.roomNumber)) return new Response(null, { status: 409 });
			if (typeof body.secret !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.roomNumber)) {
				return new Response(null, { status: 400 });
			}
			room.claim = { number: body.roomNumber, secret: body.secret };
			numbers.set(body.roomNumber, room);
			return new Response(null, { status: 201 });
		},
		websocket: {
			open(ws: Socket) {
				const { id, role } = ws.data;
				const room = rooms.get(id);
				if (role === "host") {
					if (room) {
						ws.close(4009, "host already connected");
						return;
					}
					rooms.set(id, { host: ws, guests: new Map(), nextPeer: 1 });
					ws.send(JSON.stringify({ t: "host-ready" }));
					return;
				}
				if (!room?.claim) {
					ws.close(4004, "no such room");
					return;
				}
				const peer = room.nextPeer++;
				ws.data.peer = peer;
				room.guests.set(peer, ws);
				room.host.send(JSON.stringify({ t: "peer-joined", peer }));
			},
			message(ws: Socket, frame) {
				if (typeof frame === "string") return;
				const room = rooms.get(ws.data.id);
				if (!room?.claim) return;
				const envelope = unpackEnvelope(frame);
				if (!envelope) return;
				if (room.host === ws) {
					if (envelope.peerId === 0) {
						for (const guest of room.guests.values()) guest.send(frame);
					} else {
						room.guests.get(envelope.peerId)?.send(frame);
					}
				} else if (room.guests.get(ws.data.peer) === ws) {
					rewriteEnvelopePeer(frame, ws.data.peer);
					room.host.send(frame);
				}
			},
			close(ws: Socket) {
				const { id, peer } = ws.data;
				const room = rooms.get(id);
				if (!room) return;
				if (room.host === ws) {
					const release = () => {
						// A later room may already own this id (and number); never
						// tear that one down from this stale close handler.
						if (rooms.get(id) !== room) return;
						rooms.delete(id);
						if (room.claim && numbers.get(room.claim.number) === room) numbers.delete(room.claim.number);
						for (const guest of room.guests.values()) {
							guest.send(JSON.stringify({ t: "room-closed" }));
							guest.close(4001, "room closed");
						}
					};
					if (hostCloseDelayMs > 0) setTimeout(release, hostCloseDelayMs);
					else release();
				} else if (room.guests.delete(peer)) {
					room.host.send(JSON.stringify({ t: "peer-left", peer }));
				}
			},
		},
	});
	return {
		/** Sever only the transport; normal socket-close handling revokes the claim. */
		dropHost(roomNumber: string) {
			const room = numbers.get(roomNumber);
			if (!room) throw new Error(`No live host to disconnect for ${roomNumber}`);
			room.host.terminate();
		},
		/** Whether the service still maps `roomNumber` to a live room. */
		hasNumber: (roomNumber: string) => numbers.has(roomNumber),
		stop: () => server.stop(true),
	};
}
