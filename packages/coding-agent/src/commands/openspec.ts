/**
 * Run the bundled OpenSpec CLI (`omp openspec ...`).
 *
 * OpenSpec owns every flag and nested subcommand, including `--help`, so this
 * command forwards the raw argv instead of parsing it. `cli.ts` pre-dispatches
 * the resource command for the same reason; the ordinary command-table entry
 * exists for help metadata and non-interactive dispatch.
 */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { openspecHelp as commandHelp } from "../cli/command-help";
import { runOpenSpecCli } from "../spec-driven/openspec-cli";

export default class OpenSpec extends Command {
	static description = commandHelp.description;

	async run(): Promise<void> {
		const result = await runOpenSpecCli(this.argv, { cwd: process.cwd(), stdio: "inherit" });
		process.exitCode = result.exitCode;
	}
}
