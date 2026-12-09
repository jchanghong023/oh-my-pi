/**
 * `omp openwiki visualize [path] [--port <port>] [--no-open] [--export <dir>]`
 *
 * A local, read-only Wiki viewer with a static export mode. No model session is
 * started; repository Wiki authoring uses JavaScript Eval.
 */
import { Args, CliUsageError, Command, Flags, renderCommandHelp } from "@oh-my-pi/pi-utils/cli";
import { openwikiHelp as commandHelp } from "../cli/command-help";
import { runVisualizeCommand, type VisualizeArgs } from "../openwiki/visualizer/index.js";

export default class OpenWiki extends Command {
	static description = commandHelp.description;
	static examples = commandHelp.examples;
	static args = {
		command: Args.string({ description: "Subcommand: visualize" }),
		path: Args.string({ description: "Wiki directory (default: ./openwiki)" }),
	};
	static flags = {
		port: Flags.string({ description: "Preferred loopback port (default: 4321)" }),
		"no-open": Flags.boolean({ description: "Do not open a browser" }),
		export: Flags.string({ description: "Export a standalone viewer to this directory" }),
	};

	async parseVisualizeArgs(): Promise<VisualizeArgs> {
		if (this.argv[0] !== "visualize") {
			throw new CliUsageError(`Unknown OpenWiki command: ${this.argv[0]}`);
		}
		const { args, flags, argv } = await this.parse(OpenWiki);
		if (argv.length > 2) throw new CliUsageError(`Unknown option for visualize: ${argv[2]}`);
		if (flags.export === "") throw new CliUsageError("--export requires a directory.");
		if (flags.export !== undefined && (flags.port !== undefined || flags["no-open"])) {
			throw new CliUsageError("--export cannot be combined with --port or --no-open.");
		}
		const port = Number(flags.port ?? 4321);
		if (!Number.isInteger(port) || port < 1024 || port > 65535) {
			throw new CliUsageError("--port must be between 1024 and 65535.");
		}
		return {
			wikiDir: args.path ?? "openwiki",
			port,
			open: !flags["no-open"],
			exportDir: flags.export ?? null,
		};
	}

	async run(): Promise<void> {
		if (this.argv.length === 0) {
			renderCommandHelp(this.config.bin, "openwiki", OpenWiki);
			return;
		}
		await runVisualizeCommand(await this.parseVisualizeArgs());
	}
}
