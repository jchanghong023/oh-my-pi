import * as fs from "node:fs/promises";

const [probe, ledger, answer] = process.argv.slice(2);
if (probe === "static") {
	await fs.appendFile(ledger, "static\n");
	process.stdout.write("    ProxyEnable    REG_DWORD    0x0\n");
} else if (probe === "automatic") {
	const destination = new URL((await Bun.stdin.text()).trim());
	await fs.appendFile(ledger, `${destination.href}\n`);
	if (answer) process.stdout.write(answer);
	else process.exitCode = 1;
} else {
	throw new Error("Unknown isolated Windows proxy probe");
}
