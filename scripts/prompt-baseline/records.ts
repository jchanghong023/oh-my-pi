import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

export const model = "opencode-go/beam-contributor";
export const endpoint = "https://opencode.ai/inference/go/v1/chat/completions";
export const variants = ["upstream", "fork", "pi"] as const;
export type Variant = (typeof variants)[number];
interface Message {
	role: string;
	content: string | { type: string; text: string }[] | null;
	tool_calls?: { id: string; function: { name: string; arguments: string } }[];
	tool_call_id?: string;
	reasoning_content?: string;
}
interface Tool {
	type: "function";
	function: { name: string; description: string; parameters: object };
}
export interface Body {
	model: string;
	messages: Message[];
	tools?: Tool[];
}
export interface Trace {
	status: number;
	body: Body;
}
export type Samples = Record<string, Trace[]>;
export interface Baseline {
	version: 1;
	revisions: { upstream: string; fork: string };
	model: string;
	endpoint: string;
	platform: string;
	bun: string;
	samples: Record<Variant, Samples>;
}

// Only the disposable project's request body crosses into the snapshot. Never include
// the transport headers, response stream, CLI logs, account state or reasoning text.
export function normalize(body: Body, project: string, lab: string): Body {
	// Delegation also sends labeling and judge calls without a tools field.
	if (
		body?.model !== model.split("/")[1] ||
		!Array.isArray(body.messages) ||
		!body.messages.length ||
		(body.tools !== undefined && !Array.isArray(body.tools))
	) {
		throw new Error("未收到指定型号的完整聊天请求");
	}
	const ids = new Map<string, string>();
	for (const m of body.messages) {
		if (m.reasoning_content !== undefined) m.reasoning_content = "[omitted]";
		if (m.role === "assistant" && m.content && m.tool_calls?.length) m.content = "[omitted]";
		for (const call of m.tool_calls ?? []) {
			if (ids.has(call.id)) throw new Error("重复的工具调用 ID");
			const id = `<CALL_${ids.size + 1}>`;
			ids.set(call.id, id);
			call.id = id;
		}
		if (m.tool_call_id) {
			const id = ids.get(m.tool_call_id);
			if (!id) throw new Error("工具结果没有对应调用");
			m.tool_call_id = id;
		}
	}
	const safe = JSON.stringify(body, (key, value) => {
		if (/^(?:authorization|api[_-]?key|access[_-]?token|cookie|password|thinking|reasoning_details)$/i.test(key)) {
			throw new Error(`请求包含不可保存的字段：${key}`);
		}
		if (typeof value !== "string") return value;
		const text = value
			.replaceAll(project, "<PROJECT>")
			.replaceAll(project.replaceAll("\\", "/"), "<PROJECT>")
			.replaceAll(lab, "<LAB>")
			.replaceAll(lab.replaceAll("\\", "/"), "<LAB>")
			.replace(/(<system-reminder>\s*Today: )\d{4}-\d{2}-\d{2}/g, "$1<DATE>");
		if (
			/(?:[a-z]:[\\/](?:Users|codes)[\\/]|\/(?:home|Users)\/[^\s/]+\/|\bBearer\s+[\w.-]{12,}|\bsk-[\w-]{16,}|-----BEGIN [^\n]*PRIVATE KEY-----)/i.test(
				text,
			)
		) {
			throw new Error(`请求 ${key} 中仍有机器路径或敏感内容，拒绝导出`);
		}
		return text;
	});
	return JSON.parse(safe);
}

export async function readTraces(project: string, lab: string): Promise<Trace[]> {
	const traces: Trace[] = [];
	const names = (await readdir(project))
		.filter(name => /^rr-session-\d+\.json$/.test(name))
		.sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
	for (const name of names) {
		const file = path.join(project, name);
		const request = await Bun.file(file).json();
		// The OpenAI-compatible client prewarms the origin with a bodyless HEAD.
		if (
			request.method === "HEAD" &&
			new URL(request.url).href === new URL("/", endpoint).href &&
			request.body === undefined
		)
			continue;
		if (request.method !== "POST" || request.url !== endpoint || request.protocol !== "http")
			throw new Error(`出现未预期请求：${name}`);
		const status = /^HTTP (\d{3})\b/.exec(
			await Bun.file(file.replace(/\.json$/, ".res.log"))
				.slice(0, 20)
				.text(),
		);
		if (!status) throw new Error(`缺少响应状态：${name}`);
		traces.push({ status: Number(status[1]), body: normalize(request.body, project, lab) });
		console.log(
			`    ${name}: ${status[1]}, ${request.body.tools?.length ?? 0} tools, ${request.body.messages.map((m: Message) => m.role).join("/")}`,
		);
	}
	if (!traces.length || traces.at(-1)?.status !== 200)
		throw new Error(`聊天请求没有成功：${traces.map(t => t.status).join(", ")}`);
	return traces;
}

// Intern identical definitions across versions and scenarios. Text is plain UTF-8
// so Git shows a changed paragraph, not an entire JSON-escaped system prompt.
export async function save(dir: string, baseline: Baseline): Promise<void> {
	await mkdir(dir);
	const textFiles = new Map<string, string>();
	const defs = new Map<string, string>();
	const tools: Record<string, Tool> = {};
	const intern = (text: string, key: string) => {
		const id = textFiles.get(text) ?? `${key}.txt`;
		textFiles.set(text, id);
		return { $text: id };
	};
	const samples = structuredClone(baseline.samples);
	for (const variant of variants) {
		for (const [scenario, traces] of Object.entries(samples[variant])) {
			for (const [i, { body }] of traces.entries()) {
				const label = `${variant}.${scenario}${i ? `.${i + 1}` : ""}`;
				for (const [j, m] of body.messages.entries()) {
					if (typeof m.content === "string" && m.content.length > 300)
						Object.assign(m, { content: intern(m.content, `${label}.${m.role}-${j}`) });
					if (Array.isArray(m.content))
						for (const [k, part] of m.content.entries()) {
							if (part.text?.length > 300)
								Object.assign(part, { text: intern(part.text, `${label}.${m.role}-${j}-${k}`) });
						}
				}
				if (!body.tools) continue;
				const refs = body.tools.map(tool => {
					const json = JSON.stringify(tool);
					let id = defs.get(json);
					if (!id) {
						const name = tool.function.name;
						if (!/^[\w-]+$/.test(name)) throw new Error("无效工具名");
						id = `${label}.${name}`;
						if (tools[id]) throw new Error(`重复工具：${name}`);
						defs.set(json, id);
						tools[id] = tool;
						if (tool.function.description.length > 300)
							Object.assign(tool.function, {
								description: intern(tool.function.description, `${id}.description`),
							});
					}
					return { $tool: id };
				});
				Object.assign(body, { tools: refs });
			}
		}
	}
	await mkdir(path.join(dir, "text"));
	for (const [text, file] of textFiles) await writeFile(path.join(dir, "text", file), text, { flag: "wx" });
	const json = (name: string, data: unknown) =>
		writeFile(path.join(dir, name), `${JSON.stringify(data, null, 2)}\n`, { flag: "wx" });
	await json("tools.json", tools);
	await json("requests.json", { ...baseline, samples });
}

export async function load(dir: string): Promise<Baseline> {
	const texts = new Map<string, string>();
	const folder = path.join(dir, "text");
	for (const name of await readdir(folder)) texts.set(name, await readFile(path.join(folder, name), "utf8"));
	const tools = new Map<string, Tool>();
	const parse = async (name: string) =>
		JSON.parse(await readFile(path.join(dir, name), "utf8"), (_, v) => {
			if (!v || typeof v !== "object") return v;
			if (Object.hasOwn(v, "$text")) {
				if (!texts.has(v.$text)) throw new Error(`缺少正文 ${v.$text}`);
				return texts.get(v.$text);
			}
			if (Object.hasOwn(v, "$tool")) {
				if (!tools.has(v.$tool)) throw new Error(`缺少工具 ${v.$tool}`);
				return tools.get(v.$tool);
			}
			return v;
		});
	for (const [id, tool] of Object.entries<Tool>(await parse("tools.json"))) tools.set(id, tool);
	const result: Baseline = await parse("requests.json");
	if (result.version !== 1 || result.model !== model || result.endpoint !== endpoint)
		throw new Error("基线格式或模型不匹配");
	return result;
}

function comparable(scenario: string, traces: Trace[]) {
	const requests = traces
		.filter(t => t.status === 200)
		.map(({ body }) => ({
			...body,
			order: body.tools?.map(t => t.function.name),
			tools: body.tools && Object.fromEntries(body.tools.map(t => [t.function.name, t])),
		}));
	if (scenario !== "child") return requests;
	// Labels and effort judgments can race the next parent turn. Preserve order
	// within each conversation; `show` still exposes the original dispatch order.
	return Object.groupBy(requests, request => {
		if (
			request.messages.some(
				m => m.role === "system" && typeof m.content === "string" && m.content.includes("⁂ Role"),
			)
		) {
			return "worker";
		}
		return request.tools ? "parent" : "auxiliary";
	});
}
function fields(a: unknown, b: unknown, prefix: string, result: string[]) {
	if (isDeepStrictEqual(a, b)) return;
	if (a && b && typeof a === "object" && typeof b === "object" && !prefix.endsWith(".order")) {
		for (const key of new Set([...Object.keys(a), ...Object.keys(b)]))
			fields(Reflect.get(a, key), Reflect.get(b, key), `${prefix}.${key}`, result);
	} else result.push(prefix);
}
export function compare(a: Samples, b: Samples): string[] {
	const result: string[] = [];
	for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
		if (!a[name] || !b[name]) result.push(`${name}: ${a[name] ? "-" : "+"}`);
		else fields(comparable(name, a[name]), comparable(name, b[name]), name, result);
	}
	return result;
}
