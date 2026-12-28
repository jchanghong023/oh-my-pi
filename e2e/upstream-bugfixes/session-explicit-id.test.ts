import { type Context, test } from "../helpers/suite";
import { loopbackModel, MODEL } from "./session-loopback-model";
import { runSessionSdk } from "./session-sdk";

export default [
	test("新建指定会话 ID 遇到原草稿在扫描后保存并释放时拒绝复用，已保存会话仍能打开", async (t: Context) => {
		const requests = await loopbackModel(t);
		const stdout = await runSessionSdk(
			t,
			`
			const cwd = process.cwd();
			const directory = path.join(cwd, "sdk-sessions");
			await mkdir(directory);
			const id = crypto.randomUUID();
			const draft = path.join(directory, "original_" + id + ".jsonl");
			const timestamp = new Date().toISOString();
			const journal = [
				{ type: "session", version: 3, id, timestamp, cwd },
				{ type: "message", id: "00000001", parentId: null, timestamp, message: { role: "user", content: "Saved while scanning", timestamp: Date.now() } },
			].map(entry => JSON.stringify(entry)).join("\\n") + "\\n";
			let publishAfterRead;
			let published = false;
			// Retain the actual local storage and listing. The supplied SDK store controls
			// only the timing of the other owner's save/release at the directory boundary.
			class PublishAfterDirectorySnapshot extends FileSessionStorage {
				listFilesSync(dir, pattern) {
					const result = super.listFilesSync(dir, pattern);
					if (path.resolve(dir) === directory && publishAfterRead) {
						const release = publishAfterRead;
						publishAfterRead = undefined;
						this.writeTextSync(draft, journal);
						release();
						published = true;
					}
					return result;
				}
			}
			const storage = new PublishAfterDirectorySnapshot();
			const { session } = await createAgentSession({ cwd, enableMCP: false, modelPattern: ${JSON.stringify(MODEL)},
				sessionManager: SessionManager.create(cwd, directory, storage), overrides: { "models.offline": true } });
			try {
				const source = session.sessionId;
				publishAfterRead = storage.claimSession(id, draft);
				if (!publishAfterRead) throw new Error("Fixture could not claim the original draft ID");
				let rejection = "";
				try { await session.newSession({ sessionId: id }); }
				catch (error) { rejection = String(error); }
				const unchanged = session.sessionId === source && await storage.readText(draft) === journal;
				const opened = await session.switchSession(draft);
				const restored = session.sessionId === id && session.messages.some(message => message.role === "user" && message.content === "Saved while scanning");
				console.log(JSON.stringify({ published, rejection, unchanged, opened, restored }));
			} finally {
				publishAfterRead?.();
				await session.dispose();
			}`,
		);
		const result = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
			published: boolean;
			rejection: string;
			unchanged: boolean;
			opened: boolean;
			restored: boolean;
		};
		t.check(
			result.published && /already in use/.test(result.rejection),
			"扫描结果返回后实际发生保存并释放，因指定 ID 已被占用而拒绝",
			result,
		);
		t.check(
			result.unchanged && result.opened && result.restored,
			"不切换当前会话、不改写保存的日志，之后可打开原完整会话",
			result,
		);
		t.equal(requests, []);
	}),
];
