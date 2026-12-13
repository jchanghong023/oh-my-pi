import { expect, it } from "bun:test";
import { cnbResponse } from "./cnb";

const wrapped = (status: number, data: unknown = { ok: true }) => JSON.stringify({ status, data });

it("decodes a normal wrapped response into its data", () => {
	expect(cnbResponse("releases", 0, wrapped(200, { id: "42", tag_name: "omp" }))).toEqual({
		id: "42",
		tag_name: "omp",
	});
});

it("returns an unwrapped JSON response unchanged", () => {
	expect(cnbResponse("releases", 0, '{"id":"42"}')).toEqual({ id: "42" });
});

it("keeps the API status error when the wrapper is non-2xx and the CLI exits 0", () => {
	expect(() => cnbResponse("releases", 0, wrapped(404, null))).toThrow("CNB API returned an error status.");
	expect(() => cnbResponse("releases", 0, wrapped(500, null))).toThrow("CNB API returned an error status.");
});

it("keeps the command failure when the CLI exits non-zero", () => {
	expect(() => cnbResponse("releases", 2, wrapped(500, null))).toThrow("CNB releases failed (2)");
});

it("reports malformed output as an unrecognized response", () => {
	expect(() => cnbResponse("releases", 0, "<html>login</html>")).toThrow("unrecognized response");
});

it("accepts the 2xx boundaries and rejects the adjacent status codes", () => {
	expect(cnbResponse("releases", 0, wrapped(200))).toEqual({ ok: true });
	expect(cnbResponse("releases", 0, wrapped(299))).toEqual({ ok: true });
	expect(() => cnbResponse("releases", 0, wrapped(199))).toThrow("CNB API returned an error status.");
	expect(() => cnbResponse("releases", 0, wrapped(300))).toThrow("CNB API returned an error status.");
});
