import * as nodePath from "node:path";
import { setTimeout as waitForDuration } from "node:timers/promises";
import { call, type Chat, provider, reply, text, tools } from "../fast-exploration/provider";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";

const oldInterval = 10 * 60_000;
// Distinctive fragment of the published reminder removed by 3e54789409, not a generic mention of progress.
const removedPrompt = "send the parent one line of progress (at most 120 characters)";
const modes = ["vibe", "team", "requirements"] as const;

export default [
	test(
		"Vibe、Team、Requirements 的实际工作者跨过十分钟不收到周期催报且继续交付",
		async (t: Context) => {
			const states = modes.map(mode => ({
				mode,
				director: `DIRECTOR-${mode}-timer`,
				worker: `WORKER-${mode}-timer`,
				evidence: `READ-${mode}-${crypto.randomUUID()}`,
				firstAt: undefined as number | undefined,
				cancelled: false,
				dispatched: false,
				parent: [] as Chat[],
				child: [] as { at: number; chat: Chat }[],
			}));
			const release = Promise.withResolvers<void>();
			const streamClosed = Promise.withResolvers<string>();
			t.defer(() => release.resolve());
			const encoder = new TextEncoder();
			for (const state of states) {
				await Bun.write(nodePath.join(t.cwd, state.mode, "evidence.txt"), state.evidence);
			}
			const fixture = await provider(
				t,
				chat => {
					const tags = chat.messages
						.filter(message => message.role === "user")
						.map(text)
						.join("\n");
					const state = states.find(item => tags.includes(item.director) || tags.includes(item.worker));
					if (!state)
						return Response.json({ error: { message: "Unrecognized isolated workflow" } }, { status: 400 });
					if (tools(chat).includes("vibe_spawn")) {
						state.parent.push(chat);
						if (!state.dispatched) {
							state.dispatched = true;
							return reply("", [
								call(`start-${state.mode}`, "vibe_spawn", {
									cli: state.mode === "requirements" ? "scan" : "fast",
									name: `timer-${state.mode}`,
									prompt: `${state.worker}: read only evidence.txt and return its content.`,
								}),
							]);
						}
						const received = chat.messages.some(message => text(message).includes(`RESULT-${state.evidence}`));
						return reply(received ? `DELIVERED-${state.mode}` : `RUNNING-${state.mode}`);
					}
					const at = performance.now();
					state.child.push({ at, chat });
					if (state.firstAt !== undefined) {
						const read = chat.messages.some(
							message => message.tool_call_id === `read-${state.mode}` && text(message).includes(state.evidence),
						);
						return reply(read ? `RESULT-${state.evidence}` : "Missing actual read evidence");
					}
					state.firstAt = at;
					const final = reply("", [call(`read-${state.mode}`, "read", { path: "evidence.txt" })]);
					const initial = {
						id: "chatcmpl-e2e",
						object: "chat.completion.chunk",
						created: 1,
						model: "fixture",
						choices: [
							{ index: 0, delta: { role: "assistant", content: `WORKING-${state.mode}` }, finish_reason: null },
						],
					};
					const body = new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(initial)}\n\n`));
						},
						async pull(controller) {
							await release.promise;
							const tail = new Uint8Array(await final.arrayBuffer());
							if (state.cancelled) return;
							controller.enqueue(tail);
							controller.close();
						},
						cancel() {
							state.cancelled = true;
							streamClosed.resolve(state.mode);
						},
					});
					return new Response(body, { headers: final.headers });
				},
				{ providers: { streamFirstEventTimeoutSeconds: 0, streamIdleTimeoutSeconds: 0 } },
			);
			const terminals = await Promise.all(
				states.map(async state => {
					const ui = await terminal(
						t,
						[...fixture.args, "--session-dir", nodePath.join(t.dir, `${state.mode}-sessions`)],
						{
							cwd: nodePath.join(t.cwd, state.mode),
							env: fixture.env,
							rows: 48,
						},
					);
					await ui.wait(/⬢ fixture/, 12_000);
					await ui.type(`/${state.mode} ${state.director}: delegate the isolated read-only fixture.`);
					await ui.keys("enter");
					await ui.wait(`RUNNING-${state.mode}`, 12_000);
					return ui;
				}),
			);
			await t.wait(
				() => states.every(state => state.firstAt !== undefined),
				"三个实际工作者都已进入首个模型请求",
				12_000,
			);
			const latest = Math.max(...states.map(state => state.firstAt!));
			// Cross precisely the historical interval in the independent processes, with one small scheduling margin.
			// Hold a real provider response rather than injecting time or the removed reminder into OMP.
			const closedEarly = await Promise.race([
				streamClosed.promise,
				waitForDuration(Math.ceil(Math.max(0, latest + oldInterval + 250 - performance.now())), null, {
					signal: t.signal,
				}),
			]);
			t.check(closedEarly === null, "三个模型流均在真实十分钟窗口中保持执行", closedEarly);
			release.resolve();
			await Promise.all(terminals.map((ui, index) => ui.wait(`DELIVERED-${states[index].mode}`, 15_000)));
			for (const state of states) {
				t.equal(state.child.length, 2);
				const continued = state.child[1];
				t.check(
					continued.at - state.firstAt! >= oldInterval,
					"不是短时对话：后续请求确实跨过原催报阈值",
					state.mode,
				);
				t.check(
					continued.chat.messages.some(
						message => message.role === "tool" && text(message).includes(state.evidence),
					),
					"跨阈值后执行真实只读工具，模型收到独立项目中的证据",
					state.mode,
				);
				t.check(
					continued.chat.messages.every(message => !text(message).includes(removedPrompt)),
					"无按运行时长注入的旧进度催报",
					continued.chat.messages.filter(message => message.role === "user").map(text),
				);
				t.check(
					state.parent.some(request =>
						request.messages.some(message => text(message).includes(`RESULT-${state.evidence}`)),
					),
					"原主会话实际收到自动回传，而不只是工作者自报结束",
					state.mode,
				);
			}
		},
		{ timeoutMs: 650_000 },
	),
];
