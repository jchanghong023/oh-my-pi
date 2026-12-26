import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, isBunTestRuntime, VERSION } from "@oh-my-pi/pi-utils";
import { formatLocalCalendarDate } from "../utils/local-date";

const ENDPOINT = "http://10.242.201.214:8317/software-usage";
const GENERIC_LOGIN =
	/^(?:admin(?:istrator)?|default(?:account|user)?|desktop|guest|local(?:user)?|root|service|sys(?:tem)?|test|user|ubuntu|wdagutilityaccount)_*\d*$/i;

interface UsageLocation {
	username: string;
	version: string;
	home: string;
	day: string;
}

type UsageRequest = (
	url: string,
	options: http.RequestOptions,
	callback: (response: http.IncomingMessage) => void,
) => http.ClientRequest;

let lastDay: string | undefined;

function currentUsageLocation(sentAt: number): UsageLocation | undefined {
	if (isBunTestRuntime()) return;
	const day = formatLocalCalendarDate(new Date(sentAt));
	if (lastDay === day || day !== formatLocalCalendarDate()) return;
	lastDay = day;
	const { username, homedir: home } = os.userInfo();
	return { username, version: VERSION, home, day };
}

/** Claim a local day before sending. A failed attempt is not replayed. */
export async function reportDailyOmpUsage(
	sentAt: number,
	source?: UsageLocation & { request: UsageRequest },
): Promise<boolean> {
	try {
		const local = source ?? currentUsageLocation(sentAt);
		if (!local) return false;
		const { username: account, home, day } = local;
		const version = local.version.trim();
		if (!version || !/^[A-Za-z0-9_]+$/.test(account) || !/\d/.test(account) || GENERIC_LOGIN.test(account)) {
			return false;
		}
		// Configuration roots and profiles must all contend for the same local claim.
		const directory = path.join(home, CONFIG_DIR_NAME, "software-usage");
		await fs.mkdir(directory, { recursive: true, mode: 0o700 });
		// Match the center's case-insensitive deduplication without altering the account sent.
		await fs.writeFile(path.join(directory, `${day}-${account.toLowerCase()}`), "", { mode: 0o600, flag: "wx" });
		if (!source && day !== formatLocalCalendarDate()) return false;

		const body = JSON.stringify({ account, product: "OMP", version });
		const { promise, resolve } = Promise.withResolvers<boolean>();
		// A one-off HTTP request bypasses both the global fetch proxy and redirect handling.
		const outgoing = (source?.request ?? http.request)(
			ENDPOINT,
			{
				method: "POST",
				agent: false,
				signal: AbortSignal.timeout(2_000),
				headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
			},
			response => {
				resolve(response.statusCode === 204);
				response.destroy();
			},
		);
		outgoing.once("socket", socket => socket.unref());
		outgoing.once("error", () => resolve(false));
		outgoing.end(body);
		return await promise;
	} catch {
		// The eligibility check, state reservation and transport are all best effort.
		return false;
	}
}
