import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Subprocess } from "bun";
import { Command } from "@oh-my-pi/pi-utils/cli";
import { $env } from "@oh-my-pi/pi-utils/env";
import { isFileLockHeld, tryAcquireFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";
import { windowsSystemDirectory } from "@oh-my-pi/pi-utils/windows-system-program";
import { yellowWeLinkHelp } from "../cli/command-help";
import { spawnDetached } from "../subprocess/detached";
import { resolveCliEntryCmd, workerEnvFromParent } from "../subprocess/worker-client";
import { writeFileAtomically } from "../utils/atomic-file";
import { parseBatchName } from "../welink/batch-name";
import { clientPid, openHistory, TransferError, tryAcquireWeLinkLock, weLinkToolEnv } from "../welink/yellow-history";
import { checkUploadTool, type Message, messageZip, upload } from "../welink/yellow-transfer";

const usage = "omp yellow-welink start（启动）| stop（停止）| status（状态）";
const busy = "本机已有黄区转发服务正在启动或运行";
const dir = path.join(os.homedir(), "AppData", "Local", "omp", "yellow-welink");
const statusFile = path.join(dir, "status.json");
const pendingFile = path.join(dir, "pending.json");
const stopFile = (token: string, stateDir = dir) => path.join(stateDir, token + ".stop");

interface Status {
	token: string;
	pid: number;
	phase: string;
	account?: string;
	group?: string;
	groupName?: string;
	pending: number;
	lastMessage?: string;
	lastUpload?: string;
	error?: string;
}
interface Pending {
	account: string;
	group: string;
	ids: number[];
	filename?: string;
	packing?: true;
	nextIds?: number[];
}

function pendingCount(batch: Pending | undefined) {
	return (batch?.ids.length ?? 0) + (batch?.nextIds?.length ?? 0);
}

function batchFilename(ids: number[]) {
	return `omp_welink_${Date.now()}_${ids[0]}_${ids[ids.length - 1]}.zip`;
}

export async function prepareWeLinkZip(file: string, batch: Pending, pack: () => Promise<Uint8Array>) {
	const { ids } = batch;

	if (!batch.filename) {
		const filename = batchFilename(ids);
		await writeFileAtomically(file, JSON.stringify({ ...batch, filename, packing: true }));
		batch.filename = filename;
		batch.packing = true;
	}
	const parsed = parseBatchName(batch.filename);
	if (!parsed || parsed.first !== String(ids[0]) || parsed.last !== String(ids[ids.length - 1]))
		throw new TransferError("待发文件名与记录号不匹配");
	const zip = path.join(path.dirname(file), batch.filename);
	// A named legacy batch may already have reached GreeneTrans. Only an explicit
	// pre-upload reservation is safe to rebuild from mutable history.
	if (!(await Bun.file(zip).exists())) {
		if (!batch.packing) throw new TransferError(`待发原包丢失，请恢复原文件 ${batch.filename}`);
		await writeFileAtomically(zip, await pack());
	}
	if (batch.packing) {
		await writeFileAtomically(file, JSON.stringify({ ...batch, packing: undefined }));
		delete batch.packing;
	}
	return zip;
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

export async function readServiceStatus(file = statusFile) {
	const state = await load<Status>(file);
	// A running instance holds its own lease, not the lease for a previous status file.
	const owned = !!state && isFileLockHeld(stopFile(state.token, path.dirname(file)));
	return { state, owned };
}

export async function withWeLinkStartup(stateDir: string, token: string, start: () => Promise<void>) {
	const status = path.join(stateDir, "status.json");
	const prior = await load<Status>(status);
	await writeFileAtomically(
		status,
		JSON.stringify({
			...prior,
			token,
			pid: process.pid,
			phase: "正在启动",
			pending: prior?.pending ?? 0,
			error: undefined,
		} satisfies Status),
	);
	try {
		await start();
	} catch (e) {
		const state = await load<Status>(status);
		await writeFileAtomically(status, JSON.stringify({ ...state, phase: "已停止", error: detail(e) }));
		throw e;
	}
}

interface ForwardHistory {
	account: string;
	group: string;
	groupName: string;
	tail: number;
	after(cursor: number): number[];
	messages(ids: number[]): Message[];
}

export async function runWeLinkForwarder({
	stateDir,
	token,
	ready,
	initialHistory,
	refreshHistory,
	send,
	now = () => performance.now(),
	wait = () => Bun.sleep(1000),
}: {
	stateDir: string;
	token: string;
	ready: string;
	initialHistory: ForwardHistory;
	refreshHistory: () => Promise<ForwardHistory>;
	send: (zip: string) => Promise<void>;
	now?: () => number;
	wait?: () => Promise<void>;
}) {
	const pending = path.join(stateDir, "pending.json");
	const status = path.join(stateDir, "status.json");
	const stop = stopFile(token, stateDir);
	const { account, group } = initialHistory;
	let batch: Pending = (await load<Pending>(pending)) ?? { account, group, ids: [] };
	if (batch.account !== account || batch.group !== group)
		throw new TransferError("待发消息属于其他账号或群，请恢复原账号");
	let cursor = initialHistory.tail;
	let quietAt = 0;
	// New records stay durable in nextIds, but must not delay or join the recovered prefix.
	let recovered = batch.nextIds?.length ?? 0;
	const prior = await load<Status>(status);
	const activity = prior?.account === account && prior.group === group ? prior : undefined;
	const state: Status = {
		account,
		group,
		token,
		pid: process.pid,
		phase: "运行中",
		groupName: initialHistory.groupName,
		pending: pendingCount(batch),
		lastMessage: activity?.lastMessage,
		lastUpload: activity?.lastUpload,
	};
	let previous = "";
	let localError: string | undefined;
	let uploadError: string | undefined;
	async function publish() {
		state.pending = pendingCount(batch);
		state.error = localError ?? uploadError;
		const json = JSON.stringify(state);
		if (json !== previous) {
			await writeFileAtomically(status, json);
			previous = json;
		}
	}
	async function save(next: Pending) {
		if (pendingCount(next)) await writeFileAtomically(pending, JSON.stringify(next));
		else await fs.rm(pending, { force: true });
		batch = next;
	}

	let inFlight: Promise<void> | undefined;
	let result: { zip: string } | { error: string } | undefined;
	// The polling loop is the only writer of pending.json, including upload acknowledgement.
	async function finishUpload() {
		if (!result) return false;
		if (inFlight) state.lastUpload = new Date().toLocaleString() + ("error" in result ? " 上传失败" : " 上传成功");
		inFlight = undefined;
		if ("error" in result) {
			uploadError = result.error;
			result = undefined;
			return true;
		}
		const { zip } = result;
		await save({ ...batch, ids: [], filename: undefined });
		result = undefined;
		uploadError = undefined;
		// After the acknowledgement is saved, a failed unlink must not cause a resend.
		await fs.rm(zip, { force: true });
		return false;
	}

	await publish();
	await writeFileAtomically(ready, "");
	try {
		while (!(await Bun.file(stop).exists())) {
			localError = undefined;
			try {
				const failed = await finishUpload();
				const source = await refreshHistory();
				state.groupName = source.groupName;
				const ids = source.after(cursor);
				if (ids.length) {
					await save({ ...batch, nextIds: batch.nextIds ? batch.nextIds.concat(ids) : ids });
					cursor = ids[ids.length - 1];
					quietAt = now() + 5000;
					state.lastMessage = new Date().toLocaleString();
				}
				if (!inFlight && !failed) {
					if (!batch.ids.length && batch.nextIds?.length && (recovered > 0 || now() >= quietAt)) {
						const split = recovered > 0 && recovered < batch.nextIds.length;
						const ids = split ? batch.nextIds.slice(0, recovered) : batch.nextIds;
						const nextIds = split ? batch.nextIds.slice(recovered) : undefined;
						await save({ account, group, ids, nextIds, filename: batchFilename(ids), packing: true });
						recovered = 0;
					}
					if (batch.ids.length) {
						const zip = await prepareWeLinkZip(pending, batch, () =>
							messageZip(account, source.messages(batch.ids)),
						);
						if (await Bun.file(stop).exists()) break;
						inFlight = send(zip).then(
							() => {
								result = { zip };
							},
							e => {
								result = { error: detail(e) };
							},
						);
					}
				}
			} catch (e) {
				localError = detail(e);
			}
			if (inFlight) state.phase = "上传中";
			else if (localError || uploadError) state.phase = "等待重试";
			else state.phase = pendingCount(batch) ? "合并中" : "运行中";
			await publish();
			await wait();
		}
	} finally {
		await inFlight;
		try {
			await finishUpload();
		} catch (e) {
			localError = detail(e);
		}
	}
	state.phase = "已停止";
	await publish();
	await fs.rm(stop, { force: true });
}

async function serve(token: string, ready: string) {
	const key = $env.WELINK_DB_KEY?.trim();
	if (!key) throw new TransferError("请配置 WELINK_DB_KEY 后重新打开终端");
	const env = weLinkToolEnv();
	const tool = path.join(
		$env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
		"GreeneTransClient",
		"GreeneTransClientTool.exe",
	);
	if (!(await Bun.file(tool).exists())) throw new TransferError("未找到 GreeneTrans 客户端");
	checkUploadTool(tool);
	let client = await clientPid(env);
	if (!client) throw new TransferError("请先启动并登录 WeLink");
	const log = path.join($env.APPDATA, "GreeneTrans", "log.txt");
	const initialHistory = await openHistory(key).catch(e => {
		if (e instanceof TransferError) throw e;
		throw new TransferError("请检查 WeLink x64 版 wxsqlite.dll 及依赖");
	});
	let history: typeof initialHistory | undefined = initialHistory;
	let checkAt = performance.now() + 15000;
	try {
		await runWeLinkForwarder({
			stateDir: dir,
			token,
			ready,
			initialHistory,
			async refreshHistory() {
				if (performance.now() >= checkAt) {
					checkAt = performance.now() + 15000;
					const pid = await clientPid(env);
					if (!pid || pid !== client) {
						history?.close();
						history = undefined;
					}
					if (pid && !history) {
						const reopened = await openHistory(key);
						if (reopened.account !== initialHistory.account || reopened.group !== initialHistory.group) {
							reopened.close();
							throw new TransferError("WeLink 账号或群已变更，等待原账号和群恢复");
						}
						history = reopened;
						client = pid;
					}
				}
				if (!history) throw new TransferError("等待 WeLink 恢复");
				return history;
			},
			send: zip => upload(tool, zip, log, env),
		});
	} finally {
		history?.close();
	}
}

async function waitForWeLinkStartup(proc: Subprocess, ready: string) {
	const file = Bun.file(ready);
	for (let i = 0; i <= 200; i++) {
		if (await file.exists()) return file.text();
		if (proc.exitCode !== null) {
			if (await file.exists()) return file.text();
			throw new TransferError("后台启动失败，请检查服务日志");
		}
		if (i < 200) await Bun.sleep(100);
	}
	proc.ref();
	proc.kill("SIGKILL");
	await proc.exited;
	throw new TransferError("后台启动超时，请检查 WeLink 和 GreeneTrans");
}

async function manage(action: string | undefined) {
	// pi-utils hashes this absolute path into a Global Windows mutex; no system file is written.
	const machine = path.join(windowsSystemDirectory(), "omp-yellow-welink");
	const worker = $env.OMP_YELLOW_INSTANCE;
	if (action === "start" && worker && /^[a-f0-9-]{36}$/.test(worker)) {
		const ready = path.join(dir, worker + ".ready");
		try {
			const lock = tryAcquireWeLinkLock(machine);
			if (!lock) {
				await writeFileAtomically(ready, busy);
				return;
			}
			try {
				const owner = tryAcquireFileLock(stopFile(worker));
				if (!owner) throw new TransferError(busy);
				try {
					await withWeLinkStartup(dir, worker, () => serve(worker, ready));
				} finally {
					owner.release();
				}
			} finally {
				lock.release();
			}
		} catch (e) {
			await writeFileAtomically(ready, detail(e));
			process.exitCode = 1;
		}
		return;
	}
	const { state, owned } = await readServiceStatus();
	if (!owned && isFileLockHeld(machine)) {
		if (action === "stop") throw new TransferError(busy + "，无法从当前账号停止");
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
		let error: string;
		try {
			error = await waitForWeLinkStartup(proc, ready);
		} catch (e) {
			// Update only our failed worker's state, never a replacement's.
			const lock = tryAcquireWeLinkLock(machine);
			if (lock) {
				try {
					const state = await load<Status>(statusFile);
					if (state?.token === token)
						await writeFileAtomically(
							statusFile,
							JSON.stringify({ ...state, phase: "已停止", error: detail(e) }),
						);
				} finally {
					lock.release();
				}
			}
			throw e;
		} finally {
			await fs.rm(ready, { force: true });
		}
		if (error === busy) console.log(busy);
		else if (error) throw new TransferError(error);
		else console.log(`已启动 PID ${proc.pid}，监听 redomp 群聊。群内所有成员的消息均会转发。\n${usage}`);
		return;
	}
	if (action === "stop") {
		if (!owned || !state) {
			console.log("服务未运行");
			return;
		}
		const stop = stopFile(state.token);
		await Bun.write(stop, "");
		console.log("正在停止，等待当前上传结束…");
		for (let i = 0; i < 1100; i++) {
			if (!isFileLockHeld(stop)) {
				const pending = await load<Pending>(pendingFile);
				console.log("已停止，保留 " + pendingCount(pending) + " 条待发消息");
				return;
			}
			await Bun.sleep(200);
		}
		throw new TransferError("服务未响应停止请求");
	}
	const count = owned ? state?.pending : pendingCount(await load<Pending>(pendingFile));
	console.log(owned ? `${state?.phase} PID ${state?.pid}` : "未运行，使用 omp yellow-welink start 启动");
	console.log(`群聊 ${state?.groupName ?? "redomp"}    待发 ${count ?? 0} 条`);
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
