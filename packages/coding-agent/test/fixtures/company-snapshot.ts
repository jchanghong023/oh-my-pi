import { once } from "node:events";
import { isMainThread, parentPort, Worker } from "node:worker_threads";
import { getCompanyConfig, getCompanyConfigError, setCompanyOfflineEnabled } from "../../src/config/company-provider";

function view() {
	const config = getCompanyConfig();
	const serialized = JSON.stringify(config);
	return {
		chat: config?.token === "chat-secret",
		vector: config?.embeddings?.apiKey === "vector-secret",
		chatUrl: config?.baseUrl,
		vectorUrl: config?.embeddings?.baseUrl,
		leaked: serialized?.includes("secret"),
		error: getCompanyConfigError(),
	};
}

if (isMainThread) {
	await setCompanyOfflineEnabled(true);
	const main = view();
	// A fresh read in the worker would no longer find the fixture credentials.
	Bun.env.CLAUDE_CONFIG_DIR = `${process.cwd()}/empty`;
	const worker = new Worker(import.meta.path);
	const [inherited] = await once(worker, "message");
	process.stdout.write(JSON.stringify({ main, worker: inherited }));
} else {
	parentPort?.postMessage(view());
}
