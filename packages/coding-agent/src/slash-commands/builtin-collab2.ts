/**
 * `/collab2` — numbered-room collaboration for the trusted intranet terminal.
 *
 * The room number is both the invitation and the only thing a colleague needs:
 * no account, identity configuration, login, or join confirmation. This command
 * never replaces `/collab`; it only opens, joins, or stops its own numbered room.
 */
import { isCollab2RoomNumber, NumberedRoomError } from "../collab/numbered-room";
import { clearSubmittedText, refuseImages } from "./helpers/draft";
import type { SlashCommandSpec } from "./types";

const COLLAB2_USAGE = "Usage: /collab2 <room-number> | /collab2 join <room-number> | /collab2 stop";

const collab2Command: SlashCommandSpec = {
	name: "collab2",
	icon: "broadcast",
	description: "Host or join collaboration by room number",
	inlineHint: "<room-number> | join <room-number> | stop",
	allowArgs: true,
	async handleTui(command, runtime) {
		// The room number grants write access to a trusted-network session, so it
		// is not extension input and must not be retained as draft history.
		if (refuseImages(command, runtime)) return;
		const ctx = runtime.ctx;
		clearSubmittedText(runtime);
		const [verb, argument, extra] = command.args.trim().split(/\s+/);
		const joining = verb === "join";
		const stopping = verb === "stop" && argument === undefined;
		const roomNumber = joining ? argument : verb;
		if (!stopping && (!roomNumber || !isCollab2RoomNumber(roomNumber) || (joining ? extra : argument))) {
			ctx.showError(COLLAB2_USAGE);
			return;
		}
		try {
			if (stopping) {
				const stopped = await ctx.collabController.stopNumberedRoom();
				ctx.showStatus(stopped ? "Collab2 room stopped" : "No hosted Collab2 room to stop");
				return;
			}
			if (!roomNumber) {
				ctx.showError(COLLAB2_USAGE);
				return;
			}
			if (joining) {
				await ctx.collabController.joinNumberedRoom(roomNumber);
				return;
			}
			const host = await ctx.collabController.startNumberedRoom(roomNumber);
			if (ctx.collabController.host === host && host.relayConnected) {
				// The number itself is the invitation; never echo it into the transcript.
				ctx.showStatus("Collab2 room opened");
			}
		} catch (err) {
			// Occupied, unavailable, and malformed requests each explain themselves;
			// anything else must not leak endpoint or credential details.
			ctx.showError(err instanceof NumberedRoomError ? err.message : "Collab2 room is unavailable");
		}
	},
};

/** Registry entry point; `/collab` keeps its own command list. */
export const collab2Commands: ReadonlyArray<SlashCommandSpec> = [collab2Command];
