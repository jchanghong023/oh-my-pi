/**
 * `omp superpowers`: run a trusted bundled Superpowers skill script.
 *
 * Raw argv is forwarded unchanged. The first argument is the only help token;
 * script flags (including `--help`) and leading global flags belong to the
 * script. CLI pre-dispatch is expected to call `runSuperpowersCommand`
 * directly; this class is the framework fallback for root help and bare
 * invocation.
 */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { superpowersHelp } from "../cli/command-help";
import { runSuperpowersCommand } from "../spec-driven/superpowers";

export default class Superpowers extends Command {
	static description = superpowersHelp.description;

	static examples = [
		"omp superpowers skills/writing-skills/render-graphs.js ../some-skill",
		"omp superpowers skills/subagent-driven-development/scripts/review-package PLAN.md BASE HEAD",
	];

	async run(): Promise<void> {
		process.exitCode = await runSuperpowersCommand(this.argv, process.cwd());
	}
}
