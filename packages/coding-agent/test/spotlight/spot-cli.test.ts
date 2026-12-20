import { expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../../src/cli.ts");

async function spot(
	cwd: string,
	url: URL | undefined,
	stdin: string,
	extraEnv: Record<string, string | undefined> = {},
) {
	const proc = Bun.spawn([process.execPath, cliEntry, "spot", "--json", "-"], {
		cwd,
		env: {
			...process.env,
			PI_CODING_AGENT_DIR: cwd,
			PI_SPOTLIGHT_EXPERIMENT: "1",
			...(url !== undefined && { STENCIL_SPOTLIGHT_URL: url.href }),
			STENCIL_API_KEY: "test-key",
			...extraEnv,
		},
		stdin: new Blob([stdin]),
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
}

test("spot ranks all nonblank lines together and reports file-aligned heat and usage", async () => {
	using dir = TempDir.createSync("omp-spot-");
	const lines = Array.from({ length: 5_123 }, (_, i) => (i % 7 === 0 ? " \t" : `row ${i}`));
	lines[1] = `${"a".repeat(4_500)} needle`;
	const items = lines.filter(line => line.trim());
	const requests: string[][] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const bytes = await request.bytes();
			const json = request.headers.get("content-encoding") === "zstd" ? await Bun.zstdDecompress(bytes) : bytes;
			const body: { items: string[] } = JSON.parse(new TextDecoder().decode(json));
			requests.push(body.items);
			const scores = body.items.map(line => (line.endsWith("needle") ? 1 : Number(line.slice(4)) / lines.length));
			return Response.json(
				{ answers: { line: { scores } }, usage: { input_tokens: 17_111 } },
				{ headers: { "stencil-cost-usd": "0.034" } },
			);
		},
	});
	try {
		const { code, stdout, stderr } = await spot(dir.path(), server.url, lines.join("\n"));
		expect(code, stderr).toBe(0);
		expect(requests).toEqual([items]);
		const result = JSON.parse(stdout);
		expect(result).toMatchObject({
			lines: lines.length,
			totalLines: lines.length,
			truncated: false,
			usage: { calls: 1, inputTokens: 17_111, costUsd: 0.034 },
		});
		expect(result.scores).toEqual(lines.map((line, i) => (line.trim() ? (i === 1 ? 1 : i / lines.length) : null)));
		expect(result.heat).toHaveLength(lines.length);
		expect(result.heat.slice(0, 3)).toBe("-90");
		expect(result.heat.at(-1)).toBe("9");
	} finally {
		server.stop(true);
	}
});

test.each(["", " \t\r\n\n"])("spot rejects empty or blank input %j without a ranking request", async stdin => {
	using dir = TempDir.createSync("omp-spot-empty-");
	let calls = 0;
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			calls++;
			return new Response(null, { status: 400 });
		},
	});
	try {
		const { code, stdout, stderr } = await spot(dir.path(), server.url, stdin);
		expect(code).toBe(1);
		expect(stderr).toContain("stdin is empty");
		expect(stdout).toBe("");
		expect(calls).toBe(0);
	} finally {
		server.stop(true);
	}
});

test("spot refuses the public cloud endpoint while the spotlight experiment is off", async () => {
	using dir = TempDir.createSync("omp-spot-experiment-off-");
	const { code, stdout, stderr } = await spot(dir.path(), undefined, "", {
		OMP_OFFLINE: undefined,
		PI_SPOTLIGHT_EXPERIMENT: undefined,
		STENCIL_SPOTLIGHT_URL: undefined,
		STENCIL_CLOUD_API_KEY: "public-cloud-key",
	});
	expect(code).toBe(1);
	expect(stdout).toBe("");
	expect(stderr).toContain("disabled by settings (spotlight.experiment.enabled)");
});

test.each([undefined, "", "   "])(
	"spot refuses the public cloud endpoint under OMP_OFFLINE for spotlight.url %j",
	async spotlightUrl => {
		using dir = TempDir.createSync("omp-spot-offline-");
		if (spotlightUrl !== undefined) {
			await Bun.write(
				path.join(dir.path(), ".omp", "settings.json"),
				JSON.stringify({ spotlight: { url: spotlightUrl } }),
			);
		}
		const { code, stdout, stderr } = await spot(dir.path(), undefined, "", {
			OMP_OFFLINE: "1",
			PI_SPOTLIGHT_EXPERIMENT: undefined,
			STENCIL_SPOTLIGHT_URL: undefined,
			STENCIL_CLOUD_API_KEY: undefined,
		});
		expect(code).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toContain("disabled in company offline mode (OMP_OFFLINE)");
	},
);

test.each(["noSpotlight", "offline"])(
	"spot reports models.%s when it blocks a custom gateway under OMP_OFFLINE",
	async setting => {
		using dir = TempDir.createSync("omp-spot-offline-gateway-denied-");
		await Bun.write(path.join(dir.path(), ".omp", "settings.json"), JSON.stringify({ models: { [setting]: true } }));
		const { code, stdout, stderr } = await spot(dir.path(), new URL("http://127.0.0.1:1"), "", {
			OMP_OFFLINE: "1",
			PI_SPOTLIGHT_EXPERIMENT: undefined,
		});
		expect(code).toBe(1);
		expect(stdout).toBe("");
		expect(stderr).toContain(`disabled by settings (models.${setting})`);
		expect(stderr).not.toContain("OMP_OFFLINE");
	},
);

test("spot still ranks through an explicit custom gateway under OMP_OFFLINE", async () => {
	using dir = TempDir.createSync("omp-spot-offline-gateway-");
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const bytes = await request.bytes();
			const json = request.headers.get("content-encoding") === "zstd" ? await Bun.zstdDecompress(bytes) : bytes;
			const body: { items: string[] } = JSON.parse(new TextDecoder().decode(json));
			return Response.json({
				answers: { line: { scores: body.items.map(() => 1) } },
				usage: { input_tokens: 1 },
			});
		},
	});
	try {
		const { code, stderr } = await spot(dir.path(), server.url, "row\n", {
			OMP_OFFLINE: "1",
			PI_SPOTLIGHT_EXPERIMENT: undefined,
		});
		expect(code, stderr).toBe(0);
	} finally {
		server.stop(true);
	}
});
