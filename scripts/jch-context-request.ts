import { writeFileSync } from "node:fs";
import * as path from "node:path";
import { requestBodyText } from "../packages/ai/src/utils/request-body";

// Preloaded only by the experiment runner. Preserve fetch properties and never consume streams.
const index = process.argv.indexOf("--session-dir");
const directory = index > 0 ? process.argv[index + 1] : undefined;
if (directory) {
	const original = globalThis.fetch;
	let observed = false;
	globalThis.fetch = new Proxy(original, {
		apply(target, receiver, args: Parameters<typeof fetch>) {
			if (observed) return Reflect.apply(target, receiver, args);
			try {
				const body = requestBodyText(args[1]);
				if (body) {
					const data = JSON.parse(body);
					if (Array.isArray(data?.tools) && (data.messages || data.input || data.contents)) {
						observed = true;
						// Responses input can be an SSE replay after an unobserved WebSocket turn.
						// Do not substitute this or any subsequent HTTP body for the first turn.
						if (!data.input) {
							writeFileSync(path.join(directory, "first-request.bytes"), String(Buffer.byteLength(body)), {
								flag: "wx",
							});
						}
					}
				}
			} catch {
				// Unsupported transports report a missing measurement, never a failed request.
			}
			return Reflect.apply(target, receiver, args);
		},
	});
}
