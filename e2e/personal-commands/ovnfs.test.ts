import * as net from "node:net";
import * as path from "node:path";
import { type Context, test } from "../helpers/suite";
import { openEditor, saveModels, submit } from "../terminal-interaction/fixture";
import { windowsExecutableFixture } from "../upstream-bugfixes/cli-windows-exe";

interface NewCheckout {
	dir: string;
	name: string;
	rev: string;
	session?: string;
}

export default [
	test("自动检测 ovnfs 时从提交创建独立副本，重复名称由服务拒绝", async (t: Context) => {
		const git = async (cwd: string, ...args: string[]) => {
			const result = await t.run(["git", "-c", "core.autocrlf=false", ...args], { cwd });
			t.check(result.code === 0, `准备本地 Git 仓库：${args.join(" ")}`, result);
			return result.stdout.trimEnd();
		};
		await git(t.cwd, "init", "-b", "ovnfs-source");
		const tracked = path.join(t.cwd, "tracked.txt");
		await Bun.write(tracked, "committed copy\n");
		await git(t.cwd, "add", "tracked.txt");
		await git(
			t.cwd,
			"-c",
			"user.name=OMP Acceptance",
			"-c",
			"user.email=omp@example.invalid",
			"commit",
			"-m",
			"fixture baseline",
		);
		const commit = await git(t.cwd, "rev-parse", "HEAD");
		const checkoutPath = path.join(t.dir, "fixture-daemon-checkout");
		await git(t.dir, "clone", "--no-hardlinks", t.cwd, checkoutPath);
		await Bun.write(tracked, "dirty source only\n");
		await Bun.write(path.join(t.cwd, "untracked.txt"), "untracked source only\n");
		const pipe = `\\\\.\\pipe\\omp-acceptance-ovnfs-${crypto.randomUUID()}`;
		const requests: NewCheckout[] = [];
		let checkout: { name: string; path: string; source: string; created: string; base: string } | undefined;
		const sockets = new Set<net.Socket>();
		const listening = Promise.withResolvers<void>();
		const daemon = net.createServer(socket => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => socket.destroy());
			let buffer: Buffer = Buffer.alloc(0);
			const send = (message: object) => {
				const body = Buffer.from(JSON.stringify(message));
				const length = Buffer.alloc(4);
				length.writeUInt32LE(body.length);
				socket.write(Buffer.concat([length, body]));
			};
			socket.on("data", (chunk: Buffer) => {
				buffer = Buffer.concat([buffer, chunk]);
				while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32LE(0)) {
					const end = 4 + buffer.readUInt32LE(0);
					const request = JSON.parse(buffer.subarray(4, end).toString()) as {
						id: number;
						hello?: unknown;
						new?: NewCheckout;
						ls?: unknown;
					};
					buffer = buffer.subarray(end);
					if (request.hello) send({ welcome: { version: 5, ops: ["new", "ls"], features: ["new.session"] } });
					else if (request.new) {
						requests.push(request.new);
						if (checkout)
							send({ id: request.id, error: { code: "exists", message: "Fixture checkout already exists" } });
						else {
							checkout = {
								name: request.new.name,
								path: checkoutPath,
								source: t.cwd,
								created: "2026-01-01T00:00:00Z",
								base: commit,
							};
							send({ id: request.id, ok: { checkout, capture: { root: t.cwd, repos: [t.cwd] } } });
						}
					} else if (request.ls) send({ id: request.id, ok: { checkouts: checkout ? [checkout] : [] } });
					else send({ id: request.id, error: { code: "invalid", message: "Unexpected fixture operation" } });
				}
			});
		});
		daemon.once("error", listening.reject);
		daemon.listen(pipe, listening.resolve);
		await listening.promise;
		t.defer(() => {
			for (const socket of sockets) socket.destroy();
			daemon.close();
		});
		const status = JSON.stringify({ version: 5, socket: pipe });
		const bin = await windowsExecutableFixture(
			t,
			"ovnfs",
			`
using System;
class FixtureOvnfs {
  public static int Main(string[] args) {
    if (Array.IndexOf(args, "start") < 0 && Array.IndexOf(args, "status") < 0) return 1;
    Console.Write(${JSON.stringify(status)});
    return 0;
  }
}`,
		);
		const agent = await saveModels(t);
		await Bun.write(
			path.join(agent, "config.yml"),
			JSON.stringify({ ovnfs: { path: path.join(bin, "ovnfs.exe") }, isolation: { backend: "auto" } }),
		);
		const ui = await openEditor(t, ["--no-session"]);
		await ui.wait("git ovnfs-source");
		await submit(ui, "/wt fixture-ovnfs-branch");
		const moved = await ui.wait(/Moved to ovnfs checkout[^\n]*fixture-daemon-checkout/);
		t.check(
			moved.includes("fixture-ovnfs-branch") &&
				requests[0]?.rev === commit &&
				path.relative(t.cwd, requests[0].dir) === "",
			"服务收到从源树干净提交创建副本的请求",
			{ moved, requests },
		);
		t.equal(await git(checkoutPath, "branch", "--show-current"), "fixture-ovnfs-branch");
		t.equal(await Bun.file(path.join(checkoutPath, "tracked.txt")).text(), "committed copy\n");
		t.equal(await Bun.file(tracked).text(), "dirty source only\n");
		t.equal(await Bun.file(path.join(t.cwd, "untracked.txt")).text(), "untracked source only\n");
		await submit(ui, `/move ${t.cwd}`);
		await ui.wait("git ovnfs-source");
		await submit(ui, "/wt fixture-ovnfs-branch");
		const duplicate = await ui.wait(/ovnfs checkout[^\n]*already exists/);
		t.equal(
			requests.map(request => request.name),
			[requests[0]?.name, requests[0]?.name],
		);
		t.check(duplicate.includes("git ovnfs-source"), "重名错误不改变当前源工作目录", duplicate);
	}),
];
