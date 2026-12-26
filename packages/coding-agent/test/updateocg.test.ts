import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { readFreeGoSnapshot } from "../src/config/free-candidates";

const cli = path.resolve(import.meta.dir, "../src/cli.ts");
const prices = (input: number, output: number) => ({ text: { input: { price: input }, output: { price: output } } });
const gift = {
	id: "gift",
	name: "Gift",
	type: "chat",
	cost: prices(0, 0),
	go: { monthly_usage: null },
	api: { responses: { base_url: "https://opencode.ai/inference/go/openai/v1" } },
};
const data = [
	gift,
	{ id: "trial", name: "Trial", type: "chat", cost: prices(0, 0) },
	{ id: "vector", name: "Vector", type: "embedding", cost: prices(0, 0) },
	...Array.from({ length: 6 }, (_, i) => ({ id: `v${i}`, name: `Model ${i}`, type: "chat", cost: prices(1, i) })),
];
const table = `| Model | Est. requests / 5 hr | Monthly limit |
| --- | --- | --- |
| Trial Limited time | Go: ∞; Go Plus: ∞ | Go: ∞ |
| Model 0 | Go: 900; Go Plus: 99,000 | Go: $200 |
| Model 1 New | Go: 1,000; Go Plus: 2,000 | Go: $15 |
| Model 2 | Go: 2,000; Go Plus: 4,000 | Go: $15 |
| Model 3 | Go: 3,000; Go Plus: 6,000 | Go: $15 |
| Model 4 | Go: 4,000; Go Plus: 8,000 | Go: $15 |
| Model 5 | Go: 5,000; Go Plus: 10,000 | Go: $15 |`;

async function run(dir: TempDir, page = table, offline = false) {
	const preload = dir.join("responses.js");
	await Bun.write(
		preload,
		`globalThis.fetch = async url => {
		if (process.env.OMP_OFFLINE === "1") process.exit(77);
		return url.endsWith("/models") ? Response.json(${JSON.stringify({ data })}) : new Response(${JSON.stringify(page)});
	};`,
	);
	const proc = Bun.spawn([process.execPath, "--preload", preload, cli, "updateocg"], {
		cwd: dir.path(),
		env: {
			...process.env,
			OMP_CONFIG_ROOT: dir.path(),
			PI_CODING_AGENT_DIR: dir.join("agent"),
			OMP_PROFILE: "",
			PI_PROFILE: "",
			OMP_OFFLINE: offline ? "1" : "0",
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, out, err] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
	return { code, out, err };
}

const selected = ["gift", "trial", "v5", "v4", "v3", "v2", "v1"].map(id => `opencode-go/${id}`);

test("keeps zero-price chats outside the five standard Go slots, even when absent from the table", async () => {
	await using dir = await TempDir.create();
	const result = await run(dir);
	expect(result.code, result.err).toBe(0);
	expect(Bun.YAML.parse(await Bun.file(dir.join("agent", "config.yml")).text())).toMatchObject({
		enabledModels: selected,
	});
});

test("replaces only global Go entries and retains scoped rules and unrelated settings", async () => {
	await using dir = await TempDir.create();
	const file = Bun.file(dir.join("agent", "config.yml"));
	const scoped = { path: "~/work", models: ["opencode-go/custom"] };
	await Bun.write(file, Bun.YAML.stringify({ enabledModels: ["other/model", "opencode-go/old", scoped], custom: 42 }));
	const result = await run(dir);
	expect(result.code, result.err).toBe(0);
	expect(Bun.YAML.parse(await file.text())).toMatchObject({
		enabledModels: ["other/model", scoped, ...selected],
		custom: 42,
	});
});

test("incomplete allowances still revoke repriced free models without overwriting the whitelist", async () => {
	await using dir = await TempDir.create();
	const file = Bun.file(dir.join("agent", "config.yml"));
	const original = "enabledModels: [opencode-go/old]\n";
	await Bun.write(file, original);
	const cache = Bun.file(dir.join("go-free-catalog.json"));
	await Bun.write(cache, JSON.stringify({ version: 1, fetchedAt: Date.now(), data: [{ ...gift, id: "v0" }] }));
	const incomplete = await run(dir, table.replace("Go: 5,000", "Go: ?"));
	expect(incomplete.code).not.toBe(0);
	expect(incomplete.err).toContain("额度");
	expect(await file.text()).toBe(original);
	const observed = await cache.json();
	expect(readFreeGoSnapshot(observed, Date.now()).map(model => model.id)).toEqual([gift.id]);

	const offline = await run(dir, table, true);
	expect(offline.code).not.toBe(0);
	expect(offline.err).toContain("内网");
	expect(await file.text()).toBe(original);
	expect(await cache.json()).toEqual(observed);
});
