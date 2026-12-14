import { expect, it } from "bun:test";
import * as path from "node:path";
import { encodeArchive } from "@oh-my-pi/pi-utils/ar";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { parseConfig } from "../src/welink/green-trans";
import { WeLinkInbox } from "../src/welink/inbox";
import type { PromptOptions } from "../src/session/agent-session-types";

async function zip(text: string) {
	return Buffer.from(await encodeArchive("zip", [["nested/task.md", text]]));
}

function host(prompt: (text: string, options?: PromptOptions) => Promise<boolean>) {
	return {
		session: { isGoalQueueIdle: () => true, prompt },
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
	const ui = host(async (text, options) => {
		sent.push(text);
		options?.onGoalQueueDelivered?.();
		return true;
	});
	const inbox = new WeLinkInbox(db, ui);
	ui.session.isGoalQueueIdle = () => false;
	await inbox.deliver();
	expect(sent).toEqual([]);
	ui.session.isGoalQueueIdle = () => true;
	for (let i = 0; i < 4; i++) await inbox.deliver();
	inbox.stop();
	const restarted = new WeLinkInbox(db, ui);
	restarted.enqueue(c);
	await restarted.deliver();
	restarted.stop();
	expect(sent).toEqual(["A", "B", "C"]);
});

it("discards broken and unsupported ZIPs and sends nested supported files in one main prompt", async () => {
	const sent: Array<[string, PromptOptions | undefined]> = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async (text, options) => {
			sent.push([text, options]);
			options?.onGoalQueueDelivered?.();
			return true;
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
	expect(sent[0][0].split("\n\n").sort()).toEqual(["context", "converted", "question"]);
	expect(sent[0][1]).toMatchObject({
		runCommands: false,
		expandPromptTemplates: false,
		images: [{ type: "image", mimeType: "image/png", data: "cG5n" }],
	});
});

it("keeps an image-only prompt until dispatch and never retries a dispatched turn after model failure", async () => {
	const attempts: string[] = [];
	const inbox = new WeLinkInbox(
		":memory:",
		host(async (text, options) => {
			attempts.push(text + options?.images?.[0].data);
			if (attempts.length === 1) return false;
			options?.onGoalQueueDelivered?.();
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
		host(async () => true),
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
