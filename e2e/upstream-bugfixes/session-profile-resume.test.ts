import * as path from "node:path";
import * as fs from "node:fs/promises";
import { rpc } from "../helpers/rpc";
import { test } from "../helpers/suite";
import { loopbackModel, MODEL } from "./session-loopback-model";
import { seedSession } from "./session-sdk";

export default [
	test("从其他目录用相对路径恢复时以 --cwd 判定环境归属，显式指定相同环境也可恢复", async t => {
		const work = path.join(t.env.OMP_CONFIG_ROOT, "profiles", "work", "agent");
		const outside = path.join(t.dir, "outside");
		await fs.mkdir(outside);
		await Bun.write(path.join(t.env.OMP_CONFIG_ROOT, "profiles", "home", "agent", "config.yml"), "{}");
		const requests = await loopbackModel(t, "work");
		const saved = await seedSession(t, "The relative resume fixture was persisted", path.join(work, "sessions"));
		const relative = path.relative(t.cwd, saved.file);
		for (const choice of [[], ["--profile", "work"]]) {
			t.step(choice.length ? "指定文件所属环境 work" : "继承 home，自动采用文件所属环境 work");
			const client = await rpc(
				t,
				[
					"--cwd",
					path.relative(outside, t.cwd),
					"--resume",
					relative,
					"--offline",
					"--no-tools",
					"--model",
					MODEL,
					...choice,
				],
				{ cwd: outside, env: { OMP_PROFILE: "home" } },
			);
			const state = await client.send({ type: "get_state" });
			t.equal(state.success, true);
			const payload = state.data as {
				sessionId: string;
				sessionFile: string;
				model: { provider: string; id: string };
			};
			t.equal(payload.sessionId, saved.id);
			t.equal(path.normalize(payload.sessionFile), path.normalize(saved.file));
			t.equal(`${payload.model.provider}/${payload.model.id}`, MODEL);
			await client.close();
		}
		t.equal(requests, []);
	}),
];
