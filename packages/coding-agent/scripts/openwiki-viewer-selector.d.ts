/** Published typing seam for `#openwiki-viewer`; checkout builds use the TS entry. */
export interface StaticVisualizerExportOptions {
	wikiRoot: string;
	outputDir: string;
}

export interface StaticVisualizerExportResult {
	outputDir: string;
	graph: { nodes: unknown[]; edges: unknown[] };
}

export interface VisualizeServerOptions {
	wikiRoot: string;
	port: number;
	open: boolean;
}

export declare function exportStaticVisualizer(
	options: StaticVisualizerExportOptions,
): Promise<StaticVisualizerExportResult>;
export declare function runVisualizeServer(options: VisualizeServerOptions): Promise<void>;
