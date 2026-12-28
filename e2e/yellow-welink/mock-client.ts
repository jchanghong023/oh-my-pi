import * as fs from "node:fs";
import * as path from "node:path";

const root = process.env.OMP_E2E_YELLOW_ROOT;
if (!root) throw new Error("Missing external fixture environment");
const [role, ...args] = process.argv.slice(2);
const event = (data: Record<string, unknown>) => {
	fs.appendFileSync(path.join(root, "boundary.jsonl"), JSON.stringify(data) + "\n");
};
const control = async (name: string, fallback: string) => {
	const file = Bun.file(path.join(root, name));
	return (await file.exists()) ? (await file.text()).trim() : fallback;
};
async function waitForRelease(name: string, ms = 8000) {
	const deadline = Date.now() + ms;
	while ((await control(name, "hold")) === "hold" && Date.now() < deadline) await Bun.sleep(50);
	return control(name, "fail");
}
if (role === "client") {
	if (args.join(" ") !== "/FI IMAGENAME eq WeLinkPC.exe /FO CSV /NH") process.exit(65);
	const pid = await control("client.pid", "4242");
	event({ kind: "client", present: /^\d+$/.test(pid) });
	if (/^\d+$/.test(pid)) console.log(`"WeLinkPC.exe","${pid}","Console","1","10 K"`);
} else if (role === "upload") {
	const zip = args[1];
	const name = path.basename(zip);
	if (
		args.length !== 3 ||
		args[0] !== "-r" ||
		args[2] !== "-h" ||
		!/^omp_welink_\d+_\d+_\d+\.zip$/.test(name) ||
		path.relative(root, zip).startsWith("..") ||
		path.isAbsolute(path.relative(root, zip))
	)
		process.exit(65);
	const copy = path.join(root, "uploads", `${crypto.randomUUID()}.zip`);
	fs.mkdirSync(path.dirname(copy), { recursive: true });
	fs.copyFileSync(zip, copy);
	const mode = await control("upload.mode", "ok");
	const log = path.join(process.env.APPDATA!, "GreeneTrans", "log.txt");
	// A valid completion belonging to somebody else's file must not confirm ours.
	if (mode === "wrong") fs.appendFileSync(log, "STOR unrelated.zip\n226 Transfer complete.\n");
	event({
		kind: "upload",
		name,
		copy,
		args: [args[0], name, args[2]],
		keyPresent: Object.keys(process.env).some(k => k.toUpperCase() === "WELINK_DB_KEY"),
	});
	const outcome = mode === "hold" ? await waitForRelease("upload.release") : mode;
	if (outcome === "fail" || outcome === "hold") process.exit(9);
	if (outcome === "ok") fs.appendFileSync(log, `STOR ${name}\n226 Transfer complete.\n`);
} else if (role === "reply") {
	if (
		args.length !== 6 ||
		args[0] !== "im" ||
		args[1] !== "send-to-group" ||
		args[2] !== "--group-id" ||
		args[4] !== "--text"
	)
		process.exit(65);
	event({
		kind: "reply",
		group: args[3],
		text: args[5],
		keyPresent: Object.keys(process.env).some(k => k.toUpperCase() === "WELINK_DB_KEY"),
	});
	const mode = await control("reply.mode", "ok");
	const outcome =
		mode === "hold" || mode === "timeout"
			? await waitForRelease("reply.release", mode === "timeout" ? 35_000 : 8000)
			: mode;
	if (mode === "timeout") event({ kind: "reply-late-exit" });
	console.log(JSON.stringify({ resultCode: outcome === "fail" || outcome === "hold" ? 2130000472 : 0 }));
} else {
	throw new Error("Unexpected external fixture request");
}
