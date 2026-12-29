/**
 * A configured-but-unreachable auth broker stays fatal (it replaces the local credential store), but startup must
 * pass recovery guidance and the original exception to the CLI fatal handler.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthBrokerError, MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { describeAuthBrokerStartupError } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { setInteractiveHost } from "@oh-my-pi/pi-utils";

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

describe("describeAuthBrokerStartupError", () => {
	it("turns a broker connection failure into recovery guidance and leaves other errors to the caller", async () => {
		const message = await describeAuthBrokerStartupError(
			new AuthBrokerError("Auth broker request failed after 2 attempt(s)"),
		);
		expect(message).toContain("Auth broker request failed after 2 attempt(s)");
		// Both recovery routes: start it, or disable it.
		expect(message).toContain("omp auth-broker serve");
		expect(message).toContain("omp config reset auth.broker.url");
		expect(message).toContain("OMP_AUTH_BROKER_URL");
		// A missing-token message passes through unchanged; unrelated errors return null so the caller rethrows.
		const err = new MissingApiKeyError(undefined, "OMP_AUTH_BROKER_URL is set but no bearer token is available.");
		expect(await describeAuthBrokerStartupError(err)).toBe(err.message);
		expect(await describeAuthBrokerStartupError(new TypeError("nope"))).toBeNull();
	});
});

describe("runRootCommand — unreachable auth broker at startup", () => {
	it("propagates recovery guidance and the original cause without printing before terminal cleanup", async () => {
		const previous = setInteractiveHost(false);
		const parsed = parseArgs([]);
		parsed.noExtensions = true;
		// An interactive launch needs a terminal on stdin; without one it exits 2.
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

		const failure = new AuthBrokerError("Auth broker request failed after 2 attempt(s)");
		let stderr = "";
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			stderr += String(chunk);
			return true;
		});

		let thrown: unknown;
		try {
			await runRootCommand(parsed, [], {
				discoverAuthStorage: async () => {
					throw failure;
				},
			});
		} catch (err) {
			thrown = err;
		} finally {
			vi.restoreAllMocks();
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
			setInteractiveHost(previous);
		}

		expect((thrown as Error).cause).toBe(failure);
		expect((thrown as Error).message).toContain("omp auth-broker serve");
		expect(stderr).not.toContain(failure.message);
	}, 15_000);
});
