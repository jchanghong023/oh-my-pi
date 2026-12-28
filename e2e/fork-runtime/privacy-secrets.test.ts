import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { terminal } from "../helpers/terminal";
import { chatReply, model, onlyFixtureMcp, privacyFixture, reply } from "./privacy-fixture";

const fakeSecret = "sk_test_Gh46n11Mn3Y6Fk21Az0r2Kd4Iq";

export default [
	...([undefined, "off", "auto", "on"] as const).map(mode =>
		test(`粘贴合成凭据：${mode ?? "未配置"}按相应保护策略处理草稿`, async (t: Context) => {
			t.secret(fakeSecret);
			const fixture = await privacyFixture(t);
			const { overlay } = await fixture.config();
			const config = path.join(t.dir, "secret-settings.yml");
			const settings = (await Bun.file(overlay).json()) as Record<string, unknown>;
			const original = JSON.stringify({ ...settings, ...(mode ? { secrets: { enabled: mode } } : {}) });
			await Bun.write(config, original);
			const ui = await terminal(
				fixture.guardedContext,
				["--model", model, "--config", config, "--no-session", ...onlyFixtureMcp],
				{
					cols: 110,
					env: fixture.env({ OMP_OFFLINE: "1" }),
				},
			);
			const prefix = "Privacy paste: ";
			await ui.type(prefix);
			await ui.wait(prefix.trimEnd());
			t.step("从真实终端粘贴检测样本，不发送草稿");
			await ui.paste(fakeSecret);
			if (mode === "auto" || mode === "on") {
				const dialog = await ui.wait("Secret detected");
				t.check(!dialog.includes(fakeSecret), "保护对话框不能显示完整凭据", dialog);
				await ui.keys("enter");
				const protectedDraft = await ui.wait("Protected as ephemeral");
				t.check(
					protectedDraft.includes(prefix.trimEnd()) && !protectedDraft.includes(fakeSecret),
					"对话框确认后保留前缀，草稿以临时占位替代凭据",
					protectedDraft,
				);
				t.step("将保护后的合成凭据草稿发送给本例模拟模型");
				await ui.keys("enter");
				await ui.wait(reply, 8_000);
				const actual = JSON.stringify(
					fixture.chats.flatMap(chat => chat.messages.filter(message => message.role === "user")),
				);
				t.check(
					actual.includes(prefix) && !actual.includes(fakeSecret),
					"实际请求包含用户文字但无完整凭据",
					actual,
				);
			} else {
				const plainDraft = await ui.wait(`${prefix}${fakeSecret}`);
				t.check(
					!plainDraft.includes("Secret detected"),
					"默认与显式 off 将凭据原样留在草稿，不弹出命名提示",
					plainDraft,
				);
				t.equal(fixture.chats, []);
			}
			await ui.close();
			t.equal(await Bun.file(config).text(), original);
		}),
	),
	...(["auto", "on"] as const).map(mode =>
		test(`密钥保护 ${mode} 的文件内容扫描边界`, async (t: Context) => {
			t.secret(fakeSecret);
			const publicText = "Visible nonsensitive project field";
			const source = `${publicText}\nExample signing key: ${fakeSecret}\n`;
			const file = path.join(t.cwd, "privacy-credential-example.txt");
			await Bun.write(file, source);
			const fixture = await privacyFixture(t, {
				settings: { secrets: { enabled: mode } },
				respond(_chat, count) {
					return count === 1 ? chatReply("", { name: "read", args: { path: file } }) : chatReply(reply);
				},
			});
			const result = await fixture.prompt("Read the synthetic credential example file", {
				args: ["--no-session", "--approval-mode", "yolo"],
				env: { OMP_OFFLINE: "1" },
			});
			t.check(result.code === 0 && result.stdout.includes(reply), "真实读文件工具完成并把结果交给模型", result);
			const output = JSON.stringify(
				fixture.chats.flatMap(chat => chat.messages.filter(message => message.role === "tool")),
			);
			t.check(output.includes(publicText), "文件工具的普通字段仍然交付模型", output);
			t.equal(output.includes(fakeSecret), mode === "auto");
			t.equal(await Bun.file(file).text(), source);
		}),
	),
];
