import * as fs from "node:fs";
import * as path from "node:path";

const root = process.env.OMP_E2E_YELLOW_ROOT;
if (!root) throw new Error("Missing external fixture environment");
const [role, ...args] = process.argv.slice(2);
const event = (data: Record<string, unknown>) => {
	fs.appendFileSync(path.join(root, "boundary.jsonl"), JSON.stringify(data) + "\n");
};
if (role === "client") {
	if (args.join(" ") !== "/FI IMAGENAME eq WeLinkPC.exe /FO CSV /NH") process.exit(65);
	console.log('"WeLinkPC.exe","4242","Console","1","10 K"');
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
	const log = path.join(process.env.APPDATA!, "GreeneTrans", "log.txt");
	event({
		kind: "upload",
		name,
		copy,
		args: [args[0], name, args[2]],
		keyPresent: Object.keys(process.env).some(k => k.toUpperCase() === "WELINK_DB_KEY"),
	});
	fs.appendFileSync(log, `STOR ${name}\n226 Transfer complete.\n`);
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
	console.log(JSON.stringify({ resultCode: 0 }));
} else {
	throw new Error("Unexpected external fixture request");
}
