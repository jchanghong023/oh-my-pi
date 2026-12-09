/**
 * `omp openwiki visualize [path] [--port <port>] [--no-open] [--export <dir>]`
 *
 * A local, read-only Wiki viewer with a static export mode. No model session is
 * started; repository Wiki authoring lives in the manual `/skill:openwiki`.
 */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { openwikiHelp as commandHelp } from "../cli/command-help";
import { parseOpenWikiArgs } from "../openwiki/visualizer/args.js";
import { runVisualizeCommand } from "../openwiki/visualizer/index.js";

export default class OpenWiki extends Command {
	// Read by completion generation (`buildSpec`), not by generic command help.
	static description = commandHelp.description;

	async run(): Promise<void> {
		const parsed = parseOpenWikiArgs(this.argv);
		if (parsed.kind === "help") {
			process.stdout.write(`${parsed.usage}\n`);
			return;
		}
		if (parsed.kind === "error") {
			process.stderr.write(`${parsed.error}\n`);
			process.exitCode = 1;
			return;
		}
		await runVisualizeCommand(parsed.args);
	}
}
