import { isCompanyOffline, isRecord } from "@oh-my-pi/pi-utils";
import { Command } from "@oh-my-pi/pi-utils/cli";
import { updateocgHelp } from "../cli/command-help";
import { hasZeroGoTextPrice, readGoChatEntries, refreshGoCatalog } from "../config/free-candidates";
import { cfgEnabledModels } from "../config/model-settings";
import { Settings } from "../config/settings";

const prefix = "opencode-go/";

function allowances(markdown: string): Map<string, number> {
	const lines = markdown.split("\n");
	const header = lines.findIndex(line => line.startsWith("| Model |") && line.includes("Est. requests / 5 hr"));
	if (header < 0) throw new Error("找不到标准 Go 每 5 小时请求额度表");
	const column = lines[header].split("|").findIndex(cell => cell.trim() === "Est. requests / 5 hr");
	const limits = new Map<string, number>();
	for (let i = header + 2; lines[i]?.startsWith("|"); i++) {
		const cells = lines[i].split("|");
		// The table appends promotional badges to the catalog display name.
		const name = cells[1].trim().replace(/(?: (?:New|Limited regions|Limited time))+$/, "");
		if (!name) continue;
		const value = /^Go: (∞|\d{1,3}(?:,\d{3})+|\d+)(?:;|$)/.exec(cells[column]?.trim() ?? "")?.[1];
		if (!value || limits.has(name)) throw new Error(`Go 额度缺失或重复：${name}`);
		limits.set(name, value === "∞" ? Infinity : Number(value.replaceAll(",", "")));
	}
	return limits;
}

interface Choice {
	id: string;
	limit?: number;
}

function selectGoModels(catalog: unknown, markdown: string): Choice[] {
	const entries = readGoChatEntries(catalog);
	const limits = allowances(markdown);
	const free: Choice[] = [];
	const paid: { id: string; limit: number }[] = [];
	const ids = new Map<string, string>();
	const names = new Map<string, boolean>();
	for (const entry of entries) {
		const { id, name, inputPrice, outputPrice } = entry;
		if (inputPrice === undefined || outputPrice === undefined) throw new Error(`Go 模型价格无效：${id}`);
		const zero = hasZeroGoTextPrice(entry);
		if (ids.get(id) === name && names.get(name) === zero) continue;
		if (ids.has(id) || names.has(name)) throw new Error(`Go 模型映射冲突：${id}`);
		ids.set(id, name);
		names.set(name, zero);
		const limit = limits.get(name);
		limits.delete(name);
		if (zero) free.push({ id });
		else if (limit !== undefined) paid.push({ id, limit });
		else throw new Error(`无法确定标准 Go 额度：${id}`);
	}
	if (limits.size || !ids.size) throw new Error("Go 模型目录为空或与额度表不匹配");
	paid.sort((a, b) => b.limit - a.limit || a.id.localeCompare(b.id));
	return free.concat(paid.slice(0, 5));
}

export default class UpdateOcg extends Command {
	static description = updateocgHelp.description;

	async run(): Promise<void> {
		await this.parse(UpdateOcg);
		if (isCompanyOffline()) throw new Error("公司内网模式不支持更新 OpenCode Go 名单");
		const signal = AbortSignal.timeout(15000);
		const [catalog, page] = await Promise.allSettled([
			refreshGoCatalog(signal),
			fetch("https://opencode.ai/console/go", { signal, headers: { Accept: "text/markdown" } }),
		]);
		if (catalog.status === "rejected") throw catalog.reason;
		if (page.status === "rejected") throw page.reason;
		if (!page.value.ok) throw new Error(`OpenCode Go 套餐请求失败：${page.value.status}`);
		const choices = selectGoModels(catalog.value, await page.value.text());
		const settings = await Settings.loadIsolated();
		const current = settings.getGlobalSettings().enabledModels ?? [];
		if (!Array.isArray(current)) throw new Error("enabledModels 必须是列表");
		const next: unknown[] = current.filter((entry: unknown) => {
			if (isRecord(entry)) return true; // Keep path-scoped rules intact.
			if (typeof entry !== "string" || !/^[\w.-]+\/.+/.test(entry)) {
				throw new Error("enabledModels 包含无法按提供商区分的规则，未更新");
			}
			return !entry.startsWith(prefix);
		});
		for (const { id } of choices) next.push(prefix + id);
		settings.writeValue(cfgEnabledModels, next, "global");
		await settings.flush();
		if (!Bun.deepEquals(settings.getGlobalSettings().enabledModels, next)) throw new Error("配置已变化，名单未保存");
		console.log("已保存 OpenCode Go 全局聊天名单：");
		for (const { id, limit } of choices)
			console.log(`${prefix}${id}\t${limit === undefined ? "免费" : `${limit} 次 / 5 小时`}`);
	}
}
