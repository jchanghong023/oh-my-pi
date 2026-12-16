import { isCompanyOffline } from "@oh-my-pi/pi-utils";
import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { runBenchCommand } from "../cli/bench-cli";
import { createDefaultBenchRuntime, normalizePositiveInteger } from "../cli/bench-runtime";
import { updatefreeHelp } from "../cli/command-help";
import { getFreeCandidates } from "../config/free-candidates";
import { getGoProvider, JCH_FREE_AUTH_ERROR } from "../config/jch-free";
import { formatModelString } from "../config/model-resolver";
import { AgentStorage } from "../session/agent-storage";
import { getFreeModelRanking, saveFreeBench } from "../session/free-ranking";

export default class UpdateFree extends Command {
	static description = updatefreeHelp.description;
	static flags = {
		runs: Flags.integer({ description: "Requests per eligible model (positive integer; default: 1)" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(UpdateFree);
		if (isCompanyOffline()) throw new Error("updatefree is unavailable in company offline mode");
		const runs = normalizePositiveInteger("runs", flags.runs, 1);
		const { modelRegistry, settings, close } = await createDefaultBenchRuntime();
		try {
			if (!modelRegistry.hasConcreteAuth(getGoProvider())) throw new Error(JCH_FREE_AUTH_ERROR);
			const { models } = await getFreeCandidates(modelRegistry, "update");
			if (models.length === 0) {
				throw new Error("No eligible free OpenCode Go chat models found; previous ranking was kept");
			}
			const storage = settings.getStorage();
			if (!(storage instanceof AgentStorage)) throw new Error("Could not open storage for the free model ranking");
			const summary = await runBenchCommand(
				{
					targets: models.map(model => ({ selector: formatModelString(model), model, thinking: undefined })),
					flags: { runs, par: 1, serviceTier: "none" },
				},
				{ createRuntime: async () => ({ modelRegistry, settings }) },
			);
			try {
				saveFreeBench(summary, storage);
			} catch (error) {
				throw new Error(`Free model ranking not saved: ${error instanceof Error ? error.message : error}`, {
					cause: error,
				});
			}
			console.log("\nSaved jch/free ranking (estimated time for 500 tokens):");
			console.log("Rank\tModel\tTTFT\ttok/s\tEstimate\tSuccessful runs");
			const successes = new Map(
				summary.models.map(report => [report.model, report.results.filter(run => run.ok).length]),
			);
			for (const [index, row] of getFreeModelRanking(models, storage).entries()) {
				const ttft = row.ttftMs === null ? "-" : `${(row.ttftMs / 1000).toFixed(2)}s`;
				const tps = row.tps === null ? "-" : row.tps.toFixed(1);
				const estimate = Number.isFinite(row.seconds) ? `${row.seconds.toFixed(2)}s` : "-";
				const status = `${successes.get(row.key)}/${runs}${row.degraded ? " (fallback)" : ""}`;
				console.log(`${index + 1}\t${row.key}\t${ttft}\t${tps}\t${estimate}\t${status}`);
			}
		} finally {
			close();
		}
	}
}
