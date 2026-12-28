// User extension exercising the main process's public Fetch API under OMP startup policy.
export default async function () {
	const url = process.env.OMP_E2E_NETWORK_REQUEST_URL;
	if (!url) throw new Error("Missing fixture URL");
	const headers = { authorization: "Bearer proxy-fixture", "content-type": "text/plain", accept: "text/plain" };
	let input: Request | string = url;
	let init: RequestInit | undefined;
	switch (process.env.OMP_E2E_NETWORK_REQUEST_FORM) {
		case "request":
			input = new Request(url, { method: "PUT", headers, body: "request-body" });
			break;
		case "stream":
			init = {
				method: "PUT",
				headers,
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("stream-body"));
						controller.close();
					},
				}),
				duplex: "half",
			} as RequestInit;
			break;
		default:
			init = { method: "PATCH", headers, body: "init-body" };
	}
	const response = await fetch(input, init);
	console.log(`network-fixture: ${response.status} ${await response.text()}`);
}
