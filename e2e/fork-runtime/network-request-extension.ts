// User extension exercising the main process's public Fetch API under OMP startup policy.
export default async function () {
	const url = process.env.OMP_E2E_NETWORK_REQUEST_URL;
	if (!url) throw new Error("Missing fixture URL");
	const headers = { authorization: "Bearer proxy-fixture", "content-type": "text/plain", accept: "text/plain" };
	const response = await fetch(url, { method: "PATCH", headers, body: "init-body" });
	console.log(`network-fixture: ${response.status} ${await response.text()}`);
}
