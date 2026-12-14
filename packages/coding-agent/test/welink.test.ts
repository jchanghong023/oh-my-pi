import { expect, it } from "bun:test";
import * as path from "node:path";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { parseConfig } from "../src/welink/green-trans";
import { WeLinkInbox, type WeLinkHost } from "../src/welink/inbox";

async function zip(text: string) {
	return Buffer.from(await encodeArchive("zip", [["nested/task.md", text]]));
}

function host(send: WeLinkHost["send"]): WeLinkHost {
	return {
		send,
		ready: () => true,
		received: () => {},
		warn: (_message: string) => {},
		pdf: { convert: async (data: Buffer) => ({ markdown: data.toString() }) },
	};
}

it("keeps password colons and decodes only the login name", () => {
	expect(parseConfig("user: dXNlcg==\r\npwd: p: a\r\nignored\r\nhost: gateway\r\n")).toEqual({
		user: "user",
		password: "p: a",
		host: "gateway",
	});
	expect(() => parseConfig("user: dXNlcg==")).toThrow();
});

it("continues receiving during a blocked turn, retries a failed head and deduplicates across restart", async () => {
	await using tmp = await TempDir.create();
	const db = path.join(tmp.path(), "queue.db");
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const failed = new WeLinkInbox(
		db,
		host(async () => {
			started.resolve();
			await release.promise;
			throw new Error("preflight failed");
		}),
	);
	const a = await zip("A"),
		b = await zip("B"),
		c = await zip("C");
	failed.enqueue(a);
	const pending = failed.deliver();
	await started.promise;
	for (const bytes of [a, b, c, b]) await failed.poll(async (_, save) => save(bytes));
	release.resolve();
	await pending;
	failed.stop();
	const sent: string[] = [];
	const ui = host(async ({ text }, delivered) => {
		sent.push(text);
		delivered();
	});
	const inbox = new WeLinkInbox(db, ui);
	ui.ready = () => false;
	await inbox.deliver();
	expect(sent).toEqual([]);
	ui.ready = () => true;
	for (let i = 0; i < 4; i++) await inbox.deliver();
	inbox.stop();
	const restarted = new WeLinkInbox(db, ui);
	restarted.enqueue(c);
	await restarted.deliver();
	restarted.stop();
	expect(sent).toEqual(["A", "B", "C"]);
});

it("can deliver B while the accepted turn A is still running", async () => {
	const finish = Promise.withResolvers<void>();
	const sent: string[] = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async ({ text }, delivered) => {
			sent.push(text);
			delivered();
			if (text === "A") await finish.promise;
		}),
	);
	try {
		inbox.enqueue(await zip("A"));
		await inbox.deliver();
		inbox.enqueue(await zip("B"));
		await inbox.deliver();
		expect(sent).toEqual(["A", "B"]);
	} finally {
		finish.resolve();
		inbox.stop();
	}
});

it("discards broken and unsupported ZIPs and sends nested supported files in one main prompt", async () => {
	const sent: Parameters<WeLinkHost["send"]>[0][] = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async (message, delivered) => {
			sent.push(message);
			delivered();
		}),
	);
	inbox.enqueue(Buffer.from("broken"));
	inbox.enqueue(Buffer.from(await encodeArchive("zip", [["no.bin", "ignore"]])));
	inbox.enqueue(
		Buffer.from(
			await encodeArchive("zip", [
				["x.md", "question"],
				["sub/y.TXT", "context"],
				["x.pdf", "converted"],
				["sub/image.PNG", "png"],
				["other.bin", "ignore"],
			]),
		),
	);
	await inbox.deliver();
	await inbox.deliver();
	inbox.stop();
	expect(sent).toHaveLength(1);
	expect(sent[0].text.split("\n\n").sort()).toEqual(["context", "converted", "question"]);
	expect(sent[0]).toMatchObject({
		images: [{ type: "image", mimeType: "image/png", data: "cG5n" }],
	});
});

it("skips unreadable PDFs without losing adjacent files or blocking later tasks", async () => {
	const sent: string[] = [];
	const warnings: string[] = [];
	const ui = host(async ({ text }, delivered) => {
		sent.push(text);
		delivered();
	});
	ui.warn = message => warnings.push(message);
	ui.pdf.convert = async () => {
		throw new Error("PDF conversion failed: invalid document");
	};
	const inbox = new WeLinkInbox(":memory:", ui);
	inbox.enqueue(Buffer.from(await encodeArchive("zip", [["bad.pdf", "bad"]])));
	inbox.enqueue(
		Buffer.from(
			await encodeArchive("zip", [
				["bad.pdf", "bad"],
				["task.md", "A"],
			]),
		),
	);
	inbox.enqueue(await zip("B"));
	await inbox.deliver();
	await inbox.deliver();
	inbox.stop();
	expect(sent).toEqual(["A", "B"]);
	expect(warnings).toHaveLength(2);
});

it("keeps an image-only prompt until dispatch and never retries a dispatched turn after model failure", async () => {
	const attempts: string[] = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async ({ text, images }, delivered) => {
			attempts.push(text + images[0].data);
			if (attempts.length === 1) return;
			delivered();
			throw new Error("model failed after dispatch");
		}),
	);
	const picture = Buffer.from(await encodeArchive("zip", [["only.jpg", "abc"]]));
	inbox.enqueue(picture);
	await inbox.deliver();
	await inbox.deliver();
	inbox.enqueue(picture);
	await inbox.deliver();
	inbox.stop();
	expect(attempts).toEqual(["YWJj", "YWJj"]);
});

it("does not overlap downloads and cancels polling on stop", async () => {
	let calls = 0;
	const inbox = new WeLinkInbox(
		":memory:",
		host(async () => {}),
	);
	const download = async (signal: AbortSignal) => {
		calls++;
		const aborted = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => aborted.resolve(), { once: true });
		await aborted.promise;
	};
	const pending = inbox.poll(download);
	await inbox.poll(async () => {
		calls++;
	});
	inbox.stop();
	await pending;
	await inbox.poll(async () => {
		calls++;
	});
	expect(calls).toBe(1);
});
