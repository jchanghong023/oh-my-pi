import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { goalFixture, PRIMARY, say, submit, toolCall } from "../session-task-goal/fixture";

export default [
	test("切换长待办时恢复各自的展开选择，展开总是从第一页开始", async (t: Context) => {
		const model = await goalFixture(t);
		const ui = await model.open();
		await ui.resize(120, 17);
		async function create(label: string) {
			const offset = model.calls.length;
			const items = Array.from({ length: 22 }, (_, i) => `${label}-${String(i + 1).padStart(2, "0")}`);
			await submit(ui, `Create ${label}`);
			toolCall(
				await model.call(offset, PRIMARY, `Create ${label}`),
				"todo",
				{ op: "init", items, i: "Build pageable checklist" },
				`list_${offset}`,
			);
			say(await model.call(offset + 1, PRIMARY, label), `Ready ${label}`);
			await ui.wait(`Ready ${label}`);
			await ui.wait(`${label}-01`);
		}
		await create("ChecklistB");
		const original = await model.journal();
		const id = path.basename(original.file, ".jsonl").split("_").at(-1)!;
		await submit(ui, "/new");
		await t.wait(async () => !(await ui.screen()).includes("ChecklistB-01"), "新会话清除原清单");
		await create("ChecklistA");
		await submit(ui, "/todo expand");
		await ui.wait("ChecklistA-02");
		await ui.keys("end");
		await ui.wait("ChecklistA-22");
		await submit(ui, `/resume ${id}`);
		const folded = await ui.wait(/TODO 0\/22[^\n]*ChecklistB-01/);
		// The compact activity card below the HUD can repeat task names in its tool arguments.
		const hud = folded.split(/[╭┌]─+ 紧凑/)[0]!;
		t.check(
			hud.includes("ChecklistB-01") &&
				!hud.includes("ChecklistB-02") &&
				!hud.includes("ChecklistB-22") &&
				!hud.includes("PgUp/PgDn"),
			"未选择展开的目标会话默认折叠",
			folded,
		);
		await submit(ui, "/todo expand");
		await ui.wait("ChecklistB-02");
		await ui.keys("end");
		await ui.wait("ChecklistB-22");
		const sessions = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: path.dirname(original.file) }));
		const other = sessions.find(file => file !== path.basename(original.file));
		t.check(other, "找到第二个会话", sessions);
		await submit(ui, `/resume ${path.basename(other, ".jsonl").split("_").at(-1)}`);
		const first = await ui.wait(/\b1\/\d+ · PgUp\/PgDn[\s\S]*ChecklistA-02/);
		t.check(
			first.includes("ChecklistA-01") && !first.includes("ChecklistA-22"),
			"按目标会话选择展开并回到首页",
			first,
		);
	}),
];
