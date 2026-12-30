import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { loopbackModel, MODEL } from "./session-loopback-model";
import { seedSession } from "./session-sdk";

const opts = { env: { PI_NO_TITLE: "1" }, cols: 120, rows: 34 };

async function resumeArgs(t: Context, file: string) {
	const config = path.join(t.dir, "schedule-settings.json");
	await Bun.write(config, JSON.stringify({ composer: { predictions: false } }));
	return ["--offline", "--config", config, "--model", MODEL, "--resume", file];
}

export default [
	test(
		"定时扩展命令执行一次，重开后不再执行也不发送给模型",
		async (t: Context) => {
			const requests = await loopbackModel(t);
			const saved = await seedSession(t, "Scheduled command fixture history");
			const extension = path.join(t.cwd, "schedule-action.ts");
			const output = path.join(t.dir, "action.log");
			await Bun.write(
				extension,
				`import { appendFile } from "node:fs/promises";
				export default function (pi) {
					pi.registerCommand("fixture-action", {
						async handler(args, ctx) {
							if ((await ctx.newSession()).cancelled) throw new Error("Session change cancelled");
							await appendFile(${JSON.stringify(output)}, args + "\\n");
						}
					});
				}`,
			);
			const args = await resumeArgs(t, saved.file);
			args.push("--tools", "read", "--trusted-extension", extension);
			const ui = await terminal(t, args, opts);
			await ui.wait("Scheduled command fixture history", 8_000);
			await ui.type("/schedule 1s /fixture-action Z81");
			await ui.keys("enter");
			await ui.wait("Scheduled prompt #1", 5_000);
			await t.wait(() => Bun.file(output).exists(), "扩展命令已写入文件", 6_000);
			await ui.type("/schedule list");
			await ui.keys("enter");
			await ui.wait("No scheduled prompts.", 5_000);
			await ui.keys("ctrl+d");
			await ui.close();
			const again = await terminal(t, args, opts);
			await again.wait("Scheduled command fixture history", 8_000);
			await again.type("/schedule list");
			await again.keys("enter");
			await again.wait("No scheduled prompts.", 5_000);
			await again.close();
			t.equal(await Bun.file(output).text(), "Z81\n");
			t.equal(requests.length, 0);
		},
		{ timeoutMs: 35_000 },
	),
];
