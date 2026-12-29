import * as fs from "node:fs/promises";
import * as path from "node:path";

const [role, ...args] = process.argv.slice(2);
if (!Bun.env.RELEASE_SANDBOX || !role) throw new Error("Missing isolated CNB fixture location");
const dir = Bun.env.RELEASE_SANDBOX;
const mode = Bun.env.RELEASE_SCENARIO;
const commit = "0011223344556677889900112233445566778899";
const assets = ["omp-windows-x64.exe", "omp-linux-x64", "omp-sdk-win32-x64.zip", "omp-sdk-linux-x64.zip"];
const ids = { repo: "fixture-storage/isolated-omp", tag: "e2e-release", release: "mock-release-55" };
const signed = "e2e-fixture-signed-url-marker";
const token = "e2e-fixture-verify-token";
const url = (name: string) =>
	`${mode === "unsafe-url" ? "http" : "https"}://invalid.example.invalid/${name}?sig=${signed}`;
const observed = async (event: string, ...values: string[]) => {
	await fs.appendFile(path.join(dir, "events.jsonl"), `${JSON.stringify([event, ...values])}\n`);
};

function requireFixture(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function build(host: string, stage: string, selected: string[]): Promise<void> {
	requireFixture(!Bun.env.CNB_TOKEN, "build received credentials");
	requireFixture(path.dirname(stage) === path.join(dir, "release-temp"), "build path outside fixture");
	await observed(`build-${host}`, ...selected);
	for (const name of selected) {
		requireFixture(assets.includes(name), "unexpected build output name");
		await Bun.write(path.join(stage, name), `fixture artifact ${name}\n`);
	}
}

async function git(host: string, command: string[]): Promise<void> {
	requireFixture(!Bun.env.CNB_TOKEN, "Git received credentials");
	const coordinator = command[0] === "-c" && command[1] === "core.hooksPath=/dev/null";
	const index = host === "linux" ? 4 : coordinator ? 2 : 0;
	const action = command.at(index);
	const flag = command.at(index + 1);
	requireFixture(
		coordinator || (host === "windows" && (action === "status" || (action === "rev-parse" && flag === "HEAD"))),
		"unsafe Git operation",
	);
	if (action === "rev-parse") {
		if (mode === "hold-verify" && flag === "HEAD" && (await Bun.file(path.join(dir, "prepared")).exists())) {
			await observed(`verify-${host}`);
			if (host === "windows") {
				console.log("changed-after-build");
				return;
			}
			await waitForResume();
		}
		if (flag === "--absolute-git-dir" && host === "windows") console.log(path.join(process.cwd(), ".git"));
		else if (flag === "HEAD")
			console.log(host === "linux" && mode === "git-mismatch" ? "unmatched-wsl-commit" : commit);
		else throw new Error("unexpected Git revision request");
	} else if (action === "status") {
		requireFixture(command.includes("--ignore-submodules=none"), "Git status ignored submodules");
		if (Bun.env.GIT_TRACE === "1") console.error("trace: built-in: git status --porcelain=v1");
		if (!coordinator && mode === "status-failed") process.exitCode = 128;
		if (
			(!coordinator && mode === "changed") ||
			(host === "windows" && mode === "dirty") ||
			(host === "linux" && mode === "dirty-submodule")
		)
			console.log(" M nested/submodule");
	} else if (action === "pull" && flag === "--ff-only") await observed(`pull-${host}`);
	else throw new Error("unexpected Git operation");
}

async function waitForResume() {
	const marker = Bun.file(path.join(dir, "resume"));
	for (let remaining = 800; !(await marker.exists()) && remaining > 0; remaining--) await Bun.sleep(10);
	requireFixture(await marker.exists(), "CNB fixture was not released");
}

switch (role) {
	case "git":
		await git("windows", args);
		break;
	case "linux-tool":
	case "windows-tool": {
		const linux = role === "linux-tool";
		const [action, ...parameters] = args;
		const workspace = Bun.env.RELEASE_WORKSPACE;
		requireFixture(
			workspace &&
				Bun.env.OMP_RELEASE_NATIVE_DIR === path.join(workspace, "packages/natives/native") &&
				!Bun.env.CNB_TOKEN,
			"Build did not isolate native inputs or leaked credentials",
		);
		if (action === "install")
			requireFixture(parameters.join(" ") === "--frozen-lockfile", "unexpected dependency installation");
		else if (action === "scripts/ci-release-build-binaries.ts") {
			requireFixture(
				parameters.join(" ") ===
					(linux ? "--targets linux-x64 --x64-variant baseline" : "--targets win32-x64 --x64-variant modern"),
				"CNB selected the wrong binary variant",
			);
			const asset = assets[linux ? 1 : 0]!;
			await observed(linux ? "build-linux" : "build-windows-binary", asset);
			await Bun.write(path.join(workspace, "packages/coding-agent/binaries", asset), `fixture artifact ${asset}\n`);
		} else if (action === "scripts/pack-sdk.ts") {
			const [file] = parameters;
			const asset = assets[linux ? 3 : 2]!;
			requireFixture(file && path.basename(file) === asset, "CNB selected the wrong SDK");
			await build(linux ? "linux" : "windows-sdk", path.dirname(file), [asset]);
		} else requireFixture(action === "scripts/build-release-native.ts", "unexpected build tool");
		break;
	}
	case "wsl.exe": {
		const [flag, distro, exec, program, ...tail] = args;
		requireFixture(flag === "-d" && distro === "Ubuntu-26.04" && exec === "--exec", "incorrect WSL distribution");
		if (program === "env") {
			requireFixture(
				tail.slice(0, 4).join(" ") === "-u CNB_TOKEN GIT_TERMINAL_PROMPT=0 git" && tail[7] === "/root/oh-my-pi",
				"incorrect WSL Git source",
			);
			await git("linux", tail.slice(4));
		} else {
			requireFixture(
				program === "bash" && tail[0] === "-l" && tail[1] === "/root/oh-my-pi/scripts/cnb-wsl.sh",
				"incorrect WSL build entry",
			);
			const [, , stage, source, version, revision] = tail;
			if (stage === "--bun-identity") {
				await observed("wsl-bun");
				console.log(
					JSON.stringify({
						version: mode === "bun-version-mismatch" ? "0.0.0" : Bun.version,
						revision: mode === "bun-revision-mismatch" ? "other" : Bun.revision,
					}),
				);
			} else {
				requireFixture(
					stage &&
						source === commit &&
						(version === Bun.version || version === "-") &&
						(revision === Bun.revision || revision === "-"),
					"incorrect Linux build identity",
				);
				requireFixture(path.dirname(stage) === path.join(dir, "release-temp"), "build path outside fixture");
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-install",
						"--preload",
						path.join(import.meta.dir, "cnb-guard.ts"),
						"scripts/cnb-build.ts",
						...tail.slice(2),
					],
					{
						cwd: Bun.env.RELEASE_WORKSPACE,
						env: { ...Bun.env, RELEASE_WSL_BUILD: "1" },
						stdin: "ignore",
						stdout: "inherit",
						stderr: "inherit",
					},
				);
				process.exitCode = await child.exited;
			}
		}
		break;
	}
	case "node.exe": {
		requireFixture(
			args.length === 2 && args[0] === "-e" && !args.some(arg => arg.includes(token) || arg.includes(signed)),
			"credential or unexpected argument on CNB CLI command line",
		);
		const message = (await Bun.stdin.json()) as { entry: string; args: string[] };
		requireFixture(
			message.entry === path.join(dir, "bin/node_modules/@cnbcool/cnb-cli/bin/cnb.js"),
			"CNB npm entry outside fixture",
		);
		const [group, action, ...flags] = message.args;
		const argument = (name: string) => flags[flags.indexOf(name) + 1];
		requireFixture(
			group === "releases" && argument("--repo") === ids.repo,
			"CNB request targeted a different repository",
		);
		if (action === "get-release-by-tag") {
			requireFixture(argument("--tag") === ids.tag, "CNB request targeted a different tag");
			await observed("lookup", ids.repo, ids.tag);
			if (mode === "malformed") {
				console.log(`<html>${url(assets[0]!)}</html>`);
				break;
			}
			if (mode === "status-199" || mode === "status-300" || mode === "cli-failed") {
				if (mode === "cli-failed") process.exitCode = 2;
				console.log(JSON.stringify({ status: mode === "status-199" ? 199 : 300, data: url(assets[0]!) }));
				break;
			}
			if (mode === "hold") await waitForResume();
			console.log(
				JSON.stringify({
					id: ids.release,
					tag_name: ids.tag,
					name: "keep fixture title",
					assets: assets.slice(mode === "missing" ? 1 : 0).map(name => ({ name })),
				}),
			);
		} else if (action === "post-release-asset-upload-url") {
			const asset = argument("--asset-name");
			requireFixture(
				asset &&
					assets.includes(asset) &&
					argument("--release-id") === ids.release &&
					flags.includes("--overwrite"),
				"upload did not target an existing attachment",
			);
			requireFixture(argument("--size") === String(`fixture artifact ${asset}\n`.length), "incorrect upload size");
			await observed("prepare", asset);
			if (mode === "hold-verify") await Bun.write(path.join(dir, "prepared"), asset);
			console.log(
				JSON.stringify({
					status: asset === "omp-linux-x64" ? 299 : 200,
					data: {
						upload_url: url(asset),
						verify_url: `/${ids.repo}/-/releases/${ids.release}/asset-upload-confirmation/${token}/${asset}`,
					},
				}),
			);
		} else if (action === "post-release-asset-upload-confirmation") {
			const asset = argument("--asset-path");
			requireFixture(
				asset &&
					assets.includes(asset) &&
					argument("--release-id") === ids.release &&
					argument("--upload-token") === token,
				"wrong attachment confirmation",
			);
			await observed("confirm", asset);
			if (mode === "hold-confirm") await waitForResume();
			if (mode === "partial" && asset === assets[2]) {
				console.error(`simulated CNB error: ${token} ${url(asset)}`);
				console.log(JSON.stringify({ status: 403, data: { private: token } }));
			} else console.log(JSON.stringify({ status: 200, data: {} }));
		} else throw new Error("unexpected CNB release mutation");
		break;
	}
	case "curl.exe": {
		requireFixture(args.join(" ") === "--disable --config -", "curl did not use protected stdin transport");
		const config = await Bun.stdin.text();
		requireFixture(config.includes('proto = "=https"'), "curl upload did not require HTTPS");
		const asset = assets.find(name => config.includes(`url = "${url(name)}"`));
		requireFixture(asset, "curl received an unexpected signed URL");
		const file = config.match(/^upload-file = "(.+)"$/m)?.[1]?.replaceAll("\\\\", "\\");
		requireFixture(
			file && path.basename(file) === asset && path.dirname(path.dirname(file)) === path.join(dir, "release-temp"),
			"curl received an unexpected artifact path",
		);
		requireFixture(
			(await Bun.file(file).text()) === `fixture artifact ${asset}\n`,
			"curl received unexpected artifact bytes",
		);
		await observed("upload", asset);
		break;
	}
	default:
		throw new Error("unexpected external program");
}
