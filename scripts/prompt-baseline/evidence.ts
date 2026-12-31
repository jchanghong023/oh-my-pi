import { type Baseline, compare, type Variant, variants } from "./records";

// The capture matrix is asymmetric: upstream has no PI switch or Fork-only modes.
const common = ["baseline", "grep", "resume", "child"];
const required: Record<Variant, string[]> = {
	upstream: [...common, "vibe"],
	fork: [...common, "switch", "vibe", "requirements", "solution", "team"],
	pi: [...common, "switch", "requirements"],
};

function summarize(label: string, data: Baseline): boolean {
	const { upstream, fork } = data.revisions;
	console.log(`${label}：upstream=${upstream} fork=${fork} ${data.model} ${data.platform} Bun ${data.bun}`);
	let incomplete = false;
	// load() shares each interned definition across all referring requests.
	const definitions = new Set<object>();
	let scenarios = 0;
	let successes = 0;
	for (const variant of variants) {
		const samples = data.samples[variant] ?? {};
		for (const scenario of new Set([...required[variant], ...Object.keys(samples)])) {
			const traces = samples[scenario];
			if (traces) scenarios++;
			let count = 0;
			for (const { status, body } of traces ?? []) {
				if (status !== 200) continue;
				count++;
				for (const tool of body.tools ?? []) definitions.add(tool);
			}
			successes += count;
			if (!count) {
				console.log(`  ${variant}/${scenario}：${traces ? "无成功请求" : "缺失场景"}`);
				incomplete = true;
			}
		}
	}
	console.log(`  场景 ${scenarios}，成功请求 ${successes}，去重工具定义 ${definitions.size}`);
	return incomplete;
}

function dynamicHint(field: string): string {
	if (field.endsWith(".function.arguments")) return "动态候选：工具调用参数";
	if (/^child\.worker\.\d+\.messages\.0\.content\b/.test(field)) return "系统正文含动态派工上下文";
	if (/^child\.\w+\.\d+\.messages\.[1-9]\d*\.content\b/.test(field)) return "动态候选：派工内容或耗时";
	return "";
}

export function compareEvidence(before: Baseline, after: Baseline): boolean {
	const missingBefore = summarize("请求基线", before);
	const missingAfter = summarize("本次采集", after);
	let review = missingBefore || missingAfter;
	const upstream = new Set<string>();
	for (const variant of variants) {
		const changes = compare(before.samples[variant] ?? {}, after.samples[variant] ?? {});
		for (const field of changes) {
			review = true;
			const scenario = field.split(/[.:]/, 1)[0];
			let source = "上游请求变化";
			if (variant === "upstream") upstream.add(field);
			else if (!required.upstream.includes(scenario)) source = "无上游对照";
			else if (upstream.has(field)) source = "上游同字段也变化，不推定继承";
			else source = "仅 Fork/PI 变化";
			const ordinary = variant === "upstream" || (variant === "fork" && required.upstream.includes(scenario));
			const kind = ordinary ? "普通" : "定制";
			const hint = dynamicHint(field);
			console.log(`  ${variant}/${field}：${kind}，${source}${hint ? `，${hint}` : ""}`);
		}
	}
	return review;
}
