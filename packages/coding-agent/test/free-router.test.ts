import { expect, test } from "bun:test";
import { createProviderErrorMessage } from "@oh-my-pi/pi-ai/providers/error-message";
import { freeFailure, freeOrder } from "../src/session/free-router";
import { testModel } from "./helpers/t-model-3";

const fast = testModel({ id: "fast" });
const vision = testModel({ id: "vision", input: ["text", "image"] });
const backup = testModel({ id: "backup" });

test("cooling down changes priority without losing the last capable model", () => {
	const ranked = [fast, vision, backup];
	const cooldowns = new Map([
		[fast.id, 10],
		[vision.id, 20],
	]);
	expect(freeOrder(ranked, { messages: [] }, cooldowns, 5)).toEqual([backup, fast, vision]);
	expect(freeOrder(ranked, { messages: [] }, cooldowns, 10)).toEqual([fast, backup, vision]);
	expect(
		freeOrder(
			ranked,
			{
				messages: [
					{ role: "user", timestamp: 1, content: [{ type: "image", mimeType: "image/png", data: "AA==" }] },
				],
			},
			cooldowns,
			5,
		),
	).toEqual([vision]);
});

test("request rejection is local to the turn, while quota and throttling have distinct recovery times", () => {
	const failure = (errorStatus: number, text: string) =>
		freeFailure(fast, { ...createProviderErrorMessage(fast, text), errorStatus });
	expect(failure(400, "invalid request").cooldown).toBeUndefined();
	expect(failure(429, "quota exhausted").cooldown).toBe(3600000);
	expect(failure(429, "Too many requests").cooldown).toBe(300000);
	expect(failure(503, "unavailable").cooldown).toBe(60000);
});
