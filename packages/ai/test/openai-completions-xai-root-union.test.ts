import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Tool, ToolChoice } from "@oh-my-pi/pi-ai/types";
import { capturePayload, completionsModel, userContext } from "./helpers/tai8";

const coverageTool: Tool = {
	name: "mcp__coverage",
	description: "coverage",
	parameters: {
		type: "object",
		properties: { project: { type: "string" }, paths: { type: "array" }, scopes: { type: "array" } },
		required: ["project"],
		anyOf: [{ required: ["paths"] }, { required: ["scopes"] }],
	} as unknown as Tool["parameters"],
};

const leftoverTool: Tool = {
	name: "mcp__leftover_union",
	description: "union",
	parameters: {
		type: "object",
		properties: { kind: { type: "string" } },
		anyOf: [
			{ required: ["kind"], minProperties: 1 },
			{ required: ["kind"], minProperties: 2 },
		],
	} as unknown as Tool["parameters"],
};

const goodTool: Tool = { name: "read_file", description: "read", parameters: type({ path: type("string") }) };

const objectUnionTool: Tool = {
	name: "mcp__object_union",
	description: "object union",
	parameters: {
		type: "object",
		properties: { kind: { type: "string" } },
		anyOf: [
			{ type: "object", properties: { a: { type: "string" } } },
			{ type: "object", properties: { b: { type: "number" } } },
		],
	} as unknown as Tool["parameters"],
};

const models = {
	openai: completionsModel({ id: "gpt-4o-mini", provider: "openai", baseUrl: "https://api.openai.com/v1" }),
	xai: completionsModel({ id: "grok-4", provider: "xai", baseUrl: "https://api.x.ai/v1" }),
};

it("keeps the path/source tool usable on Go Beam without weakening other Go models", async () => {
	const parameters = {
		type: "object",
		properties: { path: { type: "string" }, source: { type: "string" } },
		oneOf: [{ required: ["path"] }, { required: ["source"] }],
		additionalProperties: false,
	};
	const tool = { ...coverageTool, parameters: parameters as unknown as Tool["parameters"] };
	const go = { provider: "opencode-go", baseUrl: "https://opencode.ai/inference/go/openai/v1" };
	const context = userContext("preview", { tools: [tool] });
	const beam = (await capturePayload(completionsModel({ ...go, id: "beam-contributor" }), context)).tools?.[0]
		?.function;
	expect(beam?.name).toBe(tool.name);
	expect(beam?.parameters?.properties).toMatchObject(parameters.properties);
	expect(beam?.parameters).not.toHaveProperty("oneOf");
	expect(beam?.parameters).not.toHaveProperty("anyOf");
	const iceman = (await capturePayload(completionsModel({ ...go, id: "iceman-contributor-free" }), context)).tools?.[0]
		?.function;
	expect(iceman?.parameters?.oneOf ?? iceman?.parameters?.anyOf).toEqual(parameters.oneOf);
});

describe("openai-completions xAI leftover-union quarantine", () => {
	it.each([
		// Exclusive-required unions flatten on xAI and survive verbatim on OpenAI.
		["xai", coverageTool, ["mcp__coverage", "read_file"], undefined],
		["openai", coverageTool, ["mcp__coverage", "read_file"], 2],
		// Leftover object-root unions are quarantined on paid xAI only.
		["openai", leftoverTool, ["mcp__leftover_union", "read_file"], 2],
		["xai", leftoverTool, ["read_file"], undefined],
		// Object-branch root unions follow the same split.
		["openai", objectUnionTool, ["mcp__object_union", "read_file"], 2],
		["xai", objectUnionTool, ["read_file"], undefined],
	] as const)("%s with %p keeps %p", async (provider, tool, names, anyOfLength) => {
		const payload = await capturePayload(models[provider], userContext("check", { tools: [tool, goodTool] }));
		expect(payload.tools?.map(t => t.function.name)).toEqual([...names]);
		expect((payload.tools?.[0]?.function.parameters?.anyOf as unknown[] | undefined)?.length).toBe(anyOfLength);
	});

	it("drops a forced tool_choice when the leftover-union tool was quarantined", async () => {
		const toolChoice: ToolChoice = { type: "tool", name: "mcp__leftover_union" };
		const payload = await capturePayload(models.xai, userContext("check", { tools: [leftoverTool, goodTool] }), {
			toolChoice,
		});
		expect(payload.tools?.map(t => t.function.name)).toEqual(["read_file"]);
		expect(payload.tool_choice).toBeUndefined();
	});
});
