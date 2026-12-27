import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { BlobStore, isBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import type { FileEntry, SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { findSessionFiles } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import { loadEntriesFromFile, resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { lastSessionTransfer, packSession, unpackSession } from "@oh-my-pi/pi-coding-agent/session/session-transfer";
import { getBlobsDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { readArchiveEntries, writeArchive } from "@oh-my-pi/pi-utils/ar";
import * as dirPaths from "@oh-my-pi/pi-utils/dirs";
import { useTempAgentDir } from "./helpers/session-dirs-3";
import { makeAssistantMessage } from "./session-manager/helpers";

const IMAGE_DATA = Buffer.alloc(4096, 7).toString("base64");

const headerOf = (entries: FileEntry[]) => entries[0] as SessionHeader;

function userImage(entries: FileEntry[]): ImageContent | undefined {
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "user" || typeof entry.message.content === "string")
			continue;
		const image = entry.message.content.find((block): block is ImageContent => block.type === "image");
		if (image) return image;
	}
}

describe("omp session pack/unpack archive", () => {
	const dirs = useTempAgentDir("omp-session-transfer-");
	const cloudCwd = () => path.join(dirs.dir, "cloud", "project");

	/** Packs a laptop session (image turn, subagent transcript, tool artifact) and switches to the cloud agent dir. */
	async function packLaptopSession(): Promise<{ source: string; archive: string; id: string }> {
		const session = SessionManager.create(dirs.cwd);
		session.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "what is in this screenshot?" },
				{ type: "image", data: IMAGE_DATA, mimeType: "image/png" },
			],
			timestamp: 1,
		});
		session.appendMessage(makeAssistantMessage());
		await session.flush();
		const source = session.getSessionFile()!;
		await session.close();
		const artifacts = source.slice(0, -".jsonl".length);
		await Bun.write(path.join(artifacts, "0-Explore.jsonl"), '{"type":"session","id":"sub","cwd":"/x"}\n');
		await Bun.write(path.join(artifacts, "1.bash.log"), "build output");
		const archive = path.join(dirs.dir, "out", "session.tar");
		expect((await packSession(source, archive)).missingBlobs).toEqual([]);
		fs.mkdirSync(cloudCwd(), { recursive: true });
		setAgentDir(path.join(dirs.dir, "cloud-agent"));
		return { source, archive, id: session.getSessionId() };
	}

	/** Rewrites one archive member and returns the edited archive's path. */
	async function editArchive(archive: string, edit: (members: Map<string, Uint8Array>) => void): Promise<string> {
		const members = await readArchiveEntries({ path: archive, format: "tar" });
		edit(members);
		const edited = path.join(dirs.dir, "edited.tar");
		await writeArchive(edited, "tar", members);
		return edited;
	}

	it("lands in the target cwd with identical entries, rewritten cwd, artifacts, and hydratable images", async () => {
		const { source, archive } = await packLaptopSession();
		const result = await unpackSession(archive, { cwd: cloudCwd() });

		expect(result.mode).toBe("created");
		expect(path.dirname(result.sessionFile)).toBe(SessionManager.getDefaultSessionDir(cloudCwd()));
		const before = await loadEntriesFromFile(source);
		const after = await loadEntriesFromFile(result.sessionFile);
		expect(headerOf(after).id).toBe(headerOf(before).id);
		expect(headerOf(after).cwd).toBe(path.resolve(cloudCwd()));
		expect(after.slice(1, -1)).toEqual(before.slice(1));
		expect(after.at(-1)).toMatchObject({ type: "custom_message", display: true });
		expect(lastSessionTransfer(after)).toEqual({
			kind: "arrived",
			fromCwd: path.resolve(dirs.cwd),
			cwd: path.resolve(cloudCwd()),
		});

		const artifacts = result.sessionFile.slice(0, -".jsonl".length);
		expect(await Bun.file(path.join(artifacts, "1.bash.log")).text()).toBe("build output");
		expect(await Bun.file(path.join(artifacts, "0-Explore.jsonl")).text()).toContain('"id":"sub"');

		// The journal keeps a blob ref; the bytes come from this machine's blob store.
		expect(isBlobRef(userImage(after)?.data ?? "")).toBe(true);
		await resolveBlobRefsInEntries(after, new BlobStore(getBlobsDir()));
		expect(userImage(after)?.data).toBe(IMAGE_DATA);
	});

	it("places the complete archive once when offline staging falls back before placement", async () => {
		const { archive, id } = await packLaptopSession();
		const blocked = path.join(dirs.dir, "blocked");
		await Bun.write(blocked, "not a directory");
		const primary = path.join(blocked, "cache");
		const fallback = path.join(dirs.dir, "persistent-temp");
		const profileCache = spyOn(dirPaths, "getAgentCacheDir").mockReturnValue(primary);
		const fallbackPath = spyOn(dirPaths, "intranetFallbackPath").mockImplementation(file =>
			file === primary ? fallback : undefined,
		);
		const offline = spyOn(dirPaths, "isCompanyOffline").mockReturnValue(true);
		const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
		Object.defineProperty(process, "platform", { ...platform, value: "linux" });
		try {
			const result = await unpackSession(archive, { cwd: cloudCwd() });
			expect(result).toMatchObject({ mode: "created", id });
			const artifacts = result.sessionFile.slice(0, -".jsonl".length);
			expect(await Bun.file(path.join(artifacts, "1.bash.log")).text()).toBe("build output");
			expect(fs.readdirSync(fallback)).toEqual([]);
			expect(await findSessionFiles(id)).toEqual([result.sessionFile]);
		} finally {
			Object.defineProperty(process, "platform", platform);
			offline.mockRestore();
			fallbackPath.mockRestore();
			profileCache.mockRestore();
		}
	});

	it("does not publish a new journal when an attachment write is incomplete", async () => {
		const { source, archive, id } = await packLaptopSession();
		const sessionFile = path.join(SessionManager.getDefaultSessionDir(cloudCwd()), path.basename(source));
		const attachment = path.join(sessionFile.slice(0, -".jsonl".length), "1.bash.log");
		const write = Bun.write.bind(Bun);
		const disk = spyOn(Bun, "write").mockImplementation(async (target, contents) => {
			if (target === attachment) {
				expect(await findSessionFiles(id)).toEqual([]);
				return write(attachment, "par");
			}
			return Reflect.apply(write, Bun, [target, contents]);
		});
		try {
			await expect(unpackSession(archive, { cwd: cloudCwd() })).rejects.toThrow(/Incomplete artifact 1\.bash\.log/);
		} finally {
			disk.mockRestore();
		}
		expect(await findSessionFiles(id)).toEqual([]);
		expect(await Bun.file(attachment).exists()).toBe(false);
	});

	it("restores the previous journal and artifacts when unpack cannot write a complete attachment", async () => {
		const { source, archive, id } = await packLaptopSession();
		setAgentDir(dirs.dir);
		const attachment = path.join(source.slice(0, -".jsonl".length), "1.bash.log");
		await Bun.write(attachment, "local output to keep");
		const journal = await Bun.file(source).text();
		const write = Bun.write.bind(Bun);
		const disk = spyOn(Bun, "write").mockImplementation(async (target, contents) => {
			if (target === attachment) return write(attachment, "par");
			return Reflect.apply(write, Bun, [target, contents]);
		});
		try {
			await expect(unpackSession(archive, { cwd: dirs.cwd })).rejects.toThrow(/Incomplete artifact 1\.bash\.log/);
		} finally {
			disk.mockRestore();
		}
		expect(await findSessionFiles(id)).toEqual([source]);
		expect(await Bun.file(source).text()).toBe(journal);
		expect(await Bun.file(attachment).text()).toBe("local output to keep");
	});

	it("rejects a tampered blob before writing anything", async () => {
		const { archive, id } = await packLaptopSession();
		let blobName = "";
		const tampered = await editArchive(archive, members => {
			blobName = [...members.keys()].find(name => name.startsWith("blobs/"))!;
			const bytes = new Uint8Array(members.get(blobName)!);
			bytes[0] ^= 0xff;
			members.set(blobName, bytes);
		});

		await expect(unpackSession(tampered, { cwd: cloudCwd() })).rejects.toThrow(/sha256/);
		expect(await findSessionFiles(id)).toEqual([]);
		expect(await new BlobStore(getBlobsDir()).has(blobName.slice("blobs/".length))).toBe(false);
	});

	it("rejects an archive from a newer format version", async () => {
		const { archive, id } = await packLaptopSession();
		const future = await editArchive(archive, members => {
			const manifest = JSON.parse(new TextDecoder().decode(members.get("manifest.json")));
			members.set("manifest.json", new TextEncoder().encode(JSON.stringify({ ...manifest, version: 2 })));
		});

		await expect(unpackSession(future, { cwd: cloudCwd() })).rejects.toThrow(/version 2/);
		expect(await findSessionFiles(id)).toEqual([]);
	});
});
