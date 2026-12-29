import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { openEditor, saveModels, submit } from "./fixture";

export default [
	test("提交等待期间切换会话，原草稿与新草稿的录音各自保留", async (t: Context) => {
		await saveModels(t);
		const release = Promise.withResolvers<void>();
		let switched = false;
		const gate = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: 0,
			async fetch() {
				switched = true;
				await release.promise;
				return new Response(null, { status: 204 });
			},
		});
		t.defer(() => {
			release.resolve();
			gate.stop(true);
		});
		await Bun.write(
			path.join(t.cwd, ".omp", "extensions", "draft-switch.ts"),
			`
export default function(pi) {
  const submitted = Promise.withResolvers();
  const switched = Promise.withResolvers();
  pi.registerCommand("arm-switch", {
    handler(_args, ctx) {
      submitted.promise.then(async () => {
        const result = await ctx.newSession();
        if (!result.cancelled) switched.resolve();
      });
      ctx.ui.notify("Draft switch armed");
    },
  });
  pi.on("input", async event => {
    if (!event.text.startsWith("/requirements original")) return;
    submitted.resolve();
    await switched.promise;
    await fetch(${JSON.stringify(gate.url.href)});
  });
}`,
		);
		const ui = await openEditor(t, ["--session-dir", path.join(t.dir, "sessions")]);
		await ui.wait("Plain Fixture");
		await submit(ui, "/arm-switch");
		await ui.wait("Draft switch armed");
		// One second of 8 kHz mono PCM, with distinct samples for the two recordings.
		const recording = Buffer.alloc(16_044);
		recording.write(
			"52494646a43e000057415645666d74201000000001000100401f0000803e00000200100064617461803e0000",
			"hex",
		);
		for (const [index, text] of ["/requirements original", "newer"].entries()) {
			const file = path.join(t.cwd, `recording-${index}.wav`);
			recording.writeInt16LE(1000 + index, 44);
			await Bun.write(file, recording);
			await ui.type(`${text} `);
			await ui.paste(file);
			await ui.wait(`${text} `);
			await ui.wait(/#1\b/);
			if (index === 0) {
				await ui.keys("enter");
				await t.wait(() => switched, "输入钩子仍在等待时已切换到新会话");
			}
		}
		release.resolve();
		const screen = await ui.wait("document mode command returned to the editor");
		t.check(
			/\/requirements original[^\n]*#2\b[\s\S]*newer[^\n]*#1\b/.test(screen),
			"原命令已退回，两个草稿中的录音指向不同附件",
			screen,
		);
	}),
];
