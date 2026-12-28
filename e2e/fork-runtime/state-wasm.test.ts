import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils/dirs";
import { rpc } from "../helpers/rpc";
import { type Context, test } from "../helpers/suite";
import { runtimeProvider, sendPrompt, toolCall } from "./state-provider";

// Raw, verified INI grammar from the release pinned in crates/ast/src/language/wasm_grammars.rs.
const grammarName = "ini-4884a74e0e60d02f.wasm";
const grammarDigest = "4884a74e0e60d02fc897b1f780c044e578ff839c9eeb6f4742d2feaef9839ece";

async function localGrammar(t: Context) {
	const provided = process.env.OMP_E2E_INI_GRAMMAR;
	if (provided && !path.isAbsolute(provided)) t.block(`OMP_E2E_INI_GRAMMAR 须指向 ${grammarName} 的绝对文件路径`);
	const root = getBaseConfigRoot();
	const candidates = provided
		? [provided]
		: [root, path.join(root, "profiles", t.profile)].map(dir => path.join(dir, "natives", "grammars", grammarName));
	for (const candidate of candidates) {
		// Do not enumerate user directories or touch any non-grammar product data.
		const file = Bun.file(candidate);
		if (!(await file.exists())) continue;
		const stat = await fs.lstat(candidate);
		if (!stat.isFile() || stat.size !== 4710) continue;
		const bytes = await file.bytes();
		const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
		if (digest === grammarDigest) return bytes;
	}
	t.block(
		`本机没有匹配产品 v1 摘要的 ${grammarName}；可用 OMP_E2E_INI_GRAMMAR 指向现有安装中已缓存的原始 WASM 文件。验收不下载正式资产。`,
	);
}

export default [
	test("已安装的 WASM 语法在下一独立进程直接复用，不访问下载服务", async (t: Context) => {
		const bytes = await localGrammar(t);
		const requests: string[] = [];
		const compressed = Bun.zstdCompressSync(bytes);
		const route = `/v1/${grammarName}.zst`;
		const mirror = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				const pathname = new URL(request.url).pathname;
				requests.push(pathname);
				return pathname === route && requests.length === 1
					? new Response(compressed)
					: new Response(null, { status: 404 });
			},
		});
		t.defer(() => {
			mirror.stop(true);
		});
		await Bun.write(path.join(t.cwd, "Fixture.ini"), "[runtime]\nneedle=omp_fixture_match\n");
		const fixture = await runtimeProvider(
			t,
			chat => {
				if (chat.messages.some(message => message.role === "tool" && message.tool_call_id === "ini-lookup"))
					return "INI fixture finished";
				return [
					toolCall("ini-lookup", "ast_grep", {
						lang: "ini",
						pat: "needle=omp_fixture_match",
						path: "Fixture.ini",
					}),
				];
			},
			{ astGrep: { enabled: true }, tools: { commands: false } },
		);
		const cache = Bun.file(
			path.join(t.env.OMP_CONFIG_ROOT, "profiles", t.profile, "natives", "grammars", grammarName),
		);
		for (const run of ["install", "reuse"]) {
			t.step(run === "install" ? "首次结构搜索，从回环镜像安装语法" : "新进程再次搜索，镜像不再提供语法");
			const before = fixture.chats.length;
			const client = await rpc(t, [...fixture.args, "--no-session", "--tools", "ast_grep"], {
				env: { ...fixture.env, PI_GRAMMARS_URL: mirror.url.origin },
			});
			await sendPrompt(t, client, run, "Search the INI fixture");
			await client.close();
			const result = fixture.chats
				.slice(before)
				.flatMap(chat => chat.messages)
				.find(message => message.tool_call_id === "ini-lookup");
			const output = typeof result?.content === "string" ? result.content : (JSON.stringify(result?.content) ?? "");
			t.check(
				/^\*2\s*\|\s*needle=omp_fixture_match\s*$/m.test(output),
				"真实结构搜索标记了 INI 文件第二行的匹配",
				output,
			);
			t.equal(requests, [route]);
			t.equal(new Bun.CryptoHasher("sha256").update(await cache.bytes()).digest("hex"), grammarDigest);
		}
	}),
];
