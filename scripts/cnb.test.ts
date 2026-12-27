import { expect, it } from "bun:test";
import { cnbResponse } from "./cnb";

const wrapped = (status: number, data: unknown = { ok: true }) => JSON.stringify({ status, data });

it("returns an unwrapped JSON response unchanged", () => {
	expect(cnbResponse("releases", 0, '{"id":"42"}')).toEqual({ id: "42" });
});

const release = { id: "42", tag_name: "omp" };
const signedUrl = "https://storage.example.test/upload?signature=private-upload-signature";

it.each([200, 299])("returns the response payload for HTTP %i", status => {
	expect(cnbResponse("releases", 0, wrapped(status, release))).toEqual(release);
});

it("classifies upload failures without exposing raw command or response output", () => {
	const failures = [
		[0, wrapped(199, signedUrl), "CNB API returned an error status."],
		[0, wrapped(300, signedUrl), "CNB API returned an error status."],
		[2, wrapped(500, signedUrl), "CNB releases failed (2)"],
		[0, `<html>${signedUrl}</html>`, "unrecognized response"],
	] as const;
	for (const [exitCode, output, diagnostic] of failures) {
		let failure: unknown;
		try {
			cnbResponse("releases", exitCode, output);
		} catch (error) {
			failure = error;
		}
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).toContain(diagnostic);
		expect(String(failure)).not.toContain("private-upload-signature");
	}
});
