/** Dispatch `omp openwiki visualize` without starting a model session. */
import * as path from "node:path";
import { exportStaticVisualizer } from "../../vendor/openwiki/src/visualize/static-export.js";
import { runVisualizeServer } from "../../vendor/openwiki/src/visualize/server.js";

export interface VisualizeArgs {
	wikiDir: string;
	port: number;
	open: boolean;
	exportDir: string | null;
}

/** Export writes only the requested directory; browsing is read-only. */
export async function runVisualizeCommand(args: VisualizeArgs): Promise<void> {
	const wikiRoot = path.resolve(process.cwd(), args.wikiDir);
	try {
		if (args.exportDir !== null) {
			const outputDir = path.resolve(process.cwd(), args.exportDir);
			const result = await exportStaticVisualizer({ wikiRoot, outputDir });
			process.stdout.write(
				`Exported static visualizer to ${result.outputDir} (${result.graph.nodes.length} pages, ${result.graph.edges.length} links).\n`,
			);
			return;
		}
		await runVisualizeServer({
			wikiRoot,
			port: args.port,
			open: args.open,
		});
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}
