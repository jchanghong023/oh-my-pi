import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "@oh-my-pi/pi-utils/cli";
import { $env } from "@oh-my-pi/pi-utils/env";
import { isFileLockHeld, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { yellowWeLinkHelp } from "../cli/command-help";
import { spawnDetached } from "../subprocess/detached";
import { resolveCliEntryCmd, workerEnvFromParent } from "../subprocess/worker-client";
import { writeFileAtomically } from "../utils/atomic-file";
import { windowsSystemDirectory, windowsSystemProgram } from "../utils/windows-system-program";
import { openHistory, TransferError } from "../welink/yellow-history";
import { messageZip, upload } from "../welink/yellow-transfer";

const usage = "omp yellow-welink start（启动）| stop（停止）| status（状态）";
const busy = "本机已有黄区转发服务正在启动或运行";
const dir = path.join(os.homedir(), "AppData", "Local", "omp", "yellow-welink");
const statusFile = path.join(dir, "status.json");
const zip = path.join(dir, "omp_welink.zip");
const pendingFile = path.join(dir, "pending.json");
const stopFile = (token: string) => path.join(dir, token + ".stop");

interface Status {
	token: string;
	pid: number;
	phase: string;
	pending: number;
	lastMessage?: string;
	lastUpload?: string;
	error?: string;
}
interface Pending {
	account: string;
	group: string;
	ids: number[];
}

async function load<T>(file: string): Promise<T | undefined> {
	try {
		return await Bun.file(file).json();
	} catch (e) {
		if (!isEnoent(e)) throw e;
	}
}
function detail(e: unknown) {
	return e instanceof TransferError ? e.message : "本地操作失败，请检查目录权限及磁盘空间";
}

async function clientRunning(env: Record<string, string>) {
	const proc = Bun.spawn(
		[windowsSystemProgram("tasklist.exe"), "/FI", "IMAGENAME eq WeLinkPC.exe", "/FO", "CSV", "/NH"],
		{ env, windowsHide: true, stdout: "pipe", stderr: "ignore", timeout: 5000 },
	);
	const result = await proc.stdout.text();
	return (await proc.exited) === 0 && /"WeLinkPC\.exe"/i.test(result);
}

async function serve(token: string, ready: string) {
	const key = $env.WELINK_DB_KEY?.trim();
	if (!key) throw new TransferError("请配置 WELINK_DB_KEY 后重新打开终端");
	const env = workerEnvFromParent();
	for (const name of Object.keys(env))
		if (name.toUpperCase() === "WELINK_DB_KEY" || name === "OMP_YELLOW_INSTANCE") delete env[name];
	const tool = path.join(
		$env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
		"GreeneTransClient",
		"GreeneTransClientTool.exe",
	);
	if (!(await Bun.file(tool).exists())) throw new TransferError("未找到 GreeneTrans 客户端");
	if (!(await clientRunning(env))) throw new TransferError("请先启动并登录 WeLink");
	const log = path.join($env.APPDATA, "GreeneTrans", "log.txt");
	const history = await openHistory(key).catch(e => {
		if (e instanceof TransferError) throw e;
		throw new TransferError("请检查 WeLink x64 版 wxsqlite.dll 及依赖");
	});
	try {
		const { account, group } = history;
		const batch = (await load<Pending>(pendingFile)) ?? { account, group, ids: [] };
		if (batch.account !== account || batch.group !== group)
			throw new TransferError("待发消息属于其他账号或群，请恢复原账号");
		let cursor = history.tail;
		let sealed = batch.ids.length > 0;
		if (!sealed) await fs.rm(zip, { force: true });
		const state: Status = { token, pid: process.pid, phase: "运行中", pending: batch.ids.length };
		let previous = "";
		async function publish() {
			state.pending = batch.ids.length;
			const json = JSON.stringify(state);
			if (json !== previous) {
				await writeFileAtomically(statusFile, json);
				previous = json;
			}
		}
		await publish();
		await writeFileAtomically(ready, "");
		let quietAt = 0;
		let checkAt = Date.now() + 15000;
		let uploaded = false;
		const stop = stopFile(token);
		while (!(await Bun.file(stop).exists())) {
			try {
				if (Date.now() >= checkAt) {
					if (!(await clientRunning(env))) throw new TransferError("等待 WeLink 恢复");
					checkAt = Date.now() + 15000;
				}
				state.error = undefined;
				if (!sealed) {
					const ids = history.after(cursor);
					if (ids.length) {
						const next = batch.ids.concat(ids);
						await writeFileAtomically(pendingFile, JSON.stringify({ account, group, ids: next }));
						batch.ids = next;
						cursor = ids[ids.length - 1];
						quietAt = performance.now() + 5000;
						state.lastMessage = new Date().toLocaleString();
					}
					state.phase = batch.ids.length ? "合并中" : "运行中";
					sealed = batch.ids.length > 0 && performance.now() >= quietAt;
				}
				if (sealed && !uploaded) {
					if (!(await Bun.file(zip).exists()))
						await writeFileAtomically(zip, await messageZip(account, history.messages(batch.ids)));
					if (await Bun.file(stop).exists()) break;
					state.phase = "上传中";
					await publish();
					try {
						await upload(tool, zip, log, env);
						state.lastUpload = new Date().toLocaleString() + " 上传成功";
					} catch (e) {
						state.lastUpload = new Date().toLocaleString() + " 上传失败";
						throw e;
					}
					uploaded = true;
				}
				// A local cleanup failure must not send an acknowledged batch a second time.
				if (uploaded) {
					await fs.rm(pendingFile, { force: true });
					await fs.rm(zip, { force: true });
					uploaded = false;
					batch.ids = [];
					sealed = false;
					state.phase = "运行中";
				}
			} catch (e) {
				state.phase = "等待重试";
				state.error = detail(e);
			}
			await publish();
			await Bun.sleep(1000);
		}
		state.phase = "已停止";
		await publish();
		await fs.rm(stop, { force: true });
	} finally {
		history.close();
	}
}

async function manage(action: string | undefined) {
	// pi-utils hashes this absolute path into a Global Windows mutex; no system file is written.
	const machine = path.join(windowsSystemDirectory(), "omp-yellow-welink");
	const worker = $env.OMP_YELLOW_INSTANCE;
	if (action === "start" && worker && /^[a-f0-9-]{36}$/.test(worker)) {
		const ready = path.join(dir, worker + ".ready");
		const lock = tryAcquireFileLock(machine);
		if (!lock) {
			await writeFileAtomically(ready, busy);
			return;
		}
		try {
			const owner = tryAcquireFileLock(statusFile);
			if (!owner) throw new TransferError(busy);
			try {
				await serve(worker, ready);
			} finally {
				owner.release();
			}
		} catch (e) {
			await writeFileAtomically(ready, detail(e));
			process.exitCode = 1;
		} finally {
			lock.release();
		}
		return;
	}
	const owned = isFileLockHeld(statusFile);
	const state = await load<Status>(statusFile);
	if (!owned && isFileLockHeld(machine)) {
		if (action === "stop") throw new TransferError(busy + "，无法从当前账号停止");
		console.log(busy);
		return;
	}
	if (owned && !state) {
		if (action === "stop") throw new TransferError("服务正在启动，请稍后重试");
		console.log(busy);
		return;
	}
	if (action === "start" && !owned) {
		await fs.mkdir(dir, { recursive: true });
		const token = crypto.randomUUID();
		const ready = path.join(dir, token + ".ready");
		const { proc } = spawnDetached(
			[...resolveCliEntryCmd(), "yellow-welink", "start"],
			dir,
			workerEnvFromParent({ OMP_YELLOW_INSTANCE: token }),
			path.join(dir, "service.log"),
		);
		for (let i = 0; i < 200; i++) {
			if (await Bun.file(ready).exists()) {
				const error = await Bun.file(ready).text();
				await fs.rm(ready, { force: true });
				if (error === busy) {
					console.log(busy);
					return;
				}
				if (error) throw new TransferError(error);
				console.log(`已启动 PID ${proc.pid}，监听 redomp 群聊。群内所有成员的消息均会转发。\n${usage}`);
				return;
			}
			if (proc.exitCode !== null && !(await Bun.file(ready).exists()))
				throw new TransferError("后台启动失败，请检查服务日志");
			await Bun.sleep(100);
		}
		await Bun.write(stopFile(token), "");
		throw new TransferError("后台启动失败或超时，请检查 WeLink 和 GreeneTrans");
	}
	if (action === "stop") {
		if (!owned || !state) {
			console.log("服务未运行");
			return;
		}
		await Bun.write(stopFile(state.token), "");
		console.log("正在停止，等待当前上传结束…");
		for (let i = 0; i < 1100; i++) {
			if (!isFileLockHeld(statusFile)) {
				const pending = await load<Pending>(pendingFile);
				console.log("已停止，保留 " + (pending?.ids.length ?? 0) + " 条待发消息");
				return;
			}
			await Bun.sleep(200);
		}
		throw new TransferError("服务未响应停止请求");
	}
	const count = owned ? state?.pending : (await load<Pending>(pendingFile))?.ids.length;
	console.log(owned ? `${state?.phase} PID ${state?.pid}` : "未运行，使用 omp yellow-welink start 启动");
	console.log("群聊 redomp    待发 " + (count ?? 0) + " 条");
	if (action === "status") {
		console.log(
			`最近消息 ${state?.lastMessage ?? "无"}\n最近上传 ${state?.lastUpload ?? "无"}\n当前错误 ${state?.error ?? "无"}`,
		);
	}
}

export default class YellowWeLink extends Command {
	static description = yellowWeLinkHelp.description;
	async run() {
		const [action] = this.argv;
		if (!action) console.log(usage);
		if (this.argv.length > 1 || (action !== undefined && !["start", "stop", "status"].includes(action))) {
			console.error(usage);
			process.exitCode = 1;
			return;
		}
		if (process.platform !== "win32" || process.arch !== "x64" || Number(os.release().split(".")[2]) < 22000) {
			console.error("仅支持 Windows 11 x64");
			if (action) process.exitCode = 1;
			return;
		}
		try {
			await manage(action);
		} catch (e) {
			console.error(detail(e));
			process.exitCode = 1;
		}
	}
}
