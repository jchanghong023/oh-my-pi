import * as fs from "node:fs";
import * as path from "node:path";
import { guardTerminalOutput, releaseTerminalOutput, writeUnguardedStderr } from "../../src/terminal-output-guard";

// The foreground guard must leave daemon-owned files alone even when the
// daemon replaces a file underneath it. Before the daemon writes there is no
// logs directory at all.
const directory = path.join(process.env.OMP_CONFIG_ROOT!, "logs");
const forced = guardTerminalOutput({ force: true });
fs.writeSync(2, "raw before\n");
writeUnguardedStderr("visible startup error\n");

const log = path.join(directory, "error_omp.log");
const replacement = path.join(directory, "replacement.tmp");
fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(log, '{"message":"older record"}\n{"message":"retained record"}\n');
fs.writeFileSync(replacement, '{"message":"retained record"}\n{"message":"new record"}\n');
fs.renameSync(replacement, log);
fs.writeSync(2, "raw after\n");
releaseTerminalOutput();
fs.writeSync(2, "restored\n");
process.stdout.write(JSON.stringify({ forced, files: fs.readdirSync(directory), body: fs.readFileSync(log, "utf8") }));
