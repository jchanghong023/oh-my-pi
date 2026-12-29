import { describe, expect, it } from "bun:test";
import { buildStealthInjectionScriptForTest, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Page } from "puppeteer-core";
import { browserFixture } from "../../helpers/Ucodingagen15";

/** The activity patch alone, and the bootstrap with no patch for the raw native control. */
const PATCH = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.activity]);
const CONTROL = buildStealthInjectionScriptForTest([]);

const VISIBILITY_GETTERS = ["hidden", "visibilityState", "webkitHidden", "webkitVisibilityState"] as const;

interface DescriptorShape {
	kind: "accessor" | "data";
	writable: boolean | null;
	enumerable: boolean;
	configurable: boolean;
	getType: string;
	setType: string;
}

interface GetterReport {
	key: string;
	name: string;
	length: number;
	/** What the page's (masked) `Function.prototype.toString` prints. */
	maskedSource: string;
	/** What a fresh realm's own, unmasked `toString` prints for the same function. */
	pristineSource: string;
	/** The same getter read through that realm's `Object.getOwnPropertyDescriptor`. */
	realmGetterSource: string;
	ownKeys: string[];
	protoIsFunctionPrototype: boolean;
	instanceOfFunction: boolean;
	descriptor: DescriptorShape;
}

interface FocusState {
	hasFocus: boolean;
	visibilityState: string;
	hidden: boolean;
	webkitHidden: boolean;
	webkitVisibilityState: string;
}

interface ActivityReport {
	prototype: {
		documentPrototype: boolean;
		ownHasFocus: boolean;
		ownVisibilityState: boolean;
		documentPrototypeSlot: boolean;
		htmlDocumentSlot: boolean;
	};
	hasFocus: {
		name: string;
		length: number;
		maskedSource: string;
		pristineSource: string;
		realmOwnSource: string;
		ownKeys: string[];
		protoIsFunctionPrototype: boolean;
		instanceOfFunction: boolean;
		descriptor: DescriptorShape;
	};
	getters: GetterReport[];
	toString: {
		maskedSource: string;
		descriptor: DescriptorShape;
	};
}

/**
 * Reads the installed focus/visibility surface in the page's main world. The pristine-realm
 * `toString` comes from a fresh same-origin iframe, the way a detector would get one; reading a
 * getter back through that realm's own `getOwnPropertyDescriptor` also exercises its registry.
 */
const PROBE = `//!world=main
(() => {
	const describe = (descriptor) => ({
		kind: "value" in descriptor ? "data" : "accessor",
		writable: "value" in descriptor ? descriptor.writable === true : null,
		enumerable: descriptor.enumerable === true,
		configurable: descriptor.configurable === true,
		getType: typeof descriptor.get,
		setType: typeof descriptor.set,
	});

	const frame = document.createElement("iframe");
	frame.style.display = "none";
	(document.body ?? document.documentElement).appendChild(frame);
	const realm = frame.contentWindow;
	const pristineToString = realm.Function.prototype.toString;
	const realmGetOwnPropertyDescriptor = realm.Object.getOwnPropertyDescriptor;
	const pristine = (fn) => pristineToString.call(fn);

	const getters = ${JSON.stringify([...VISIBILITY_GETTERS])}.map((key) => {
		const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, key);
		return {
			key,
			name: descriptor.get.name,
			length: descriptor.get.length,
			maskedSource: descriptor.get.toString(),
			pristineSource: pristine(descriptor.get),
			realmGetterSource: pristine(realmGetOwnPropertyDescriptor(Document.prototype, key).get),
			ownKeys: Object.getOwnPropertyNames(descriptor.get).sort(),
			protoIsFunctionPrototype: Object.getPrototypeOf(descriptor.get) === Function.prototype,
			instanceOfFunction: descriptor.get instanceof Function,
			descriptor: describe(descriptor),
		};
	});

	const hasFocusDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "hasFocus");
	const toStringDescriptor = Object.getOwnPropertyDescriptor(Function.prototype, "toString");

	const report = {
		prototype: {
			documentPrototype: Object.getPrototypeOf(document) === HTMLDocument.prototype,
			ownHasFocus: Object.hasOwn(document, "hasFocus"),
			ownVisibilityState: Object.hasOwn(document, "visibilityState"),
			documentPrototypeSlot: Object.hasOwn(Document.prototype, "hasFocus"),
			htmlDocumentSlot: Object.hasOwn(HTMLDocument.prototype, "hasFocus"),
		},
		hasFocus: {
			name: hasFocusDescriptor.value.name,
			length: hasFocusDescriptor.value.length,
			maskedSource: hasFocusDescriptor.value.toString(),
			pristineSource: pristine(hasFocusDescriptor.value),
			realmOwnSource: pristine(realm.Document.prototype.hasFocus),
			ownKeys: Object.getOwnPropertyNames(hasFocusDescriptor.value).sort(),
			protoIsFunctionPrototype: Object.getPrototypeOf(hasFocusDescriptor.value) === Function.prototype,
			instanceOfFunction: hasFocusDescriptor.value instanceof Function,
			descriptor: describe(hasFocusDescriptor),
		},
		getters,
		toString: {
			maskedSource: toStringDescriptor.value.toString(),
			descriptor: describe(toStringDescriptor),
		},
	};
	frame.remove();
	return report;
})()`;

const READ_STATE = `//!world=main
(() => ({
	hasFocus: document.hasFocus(),
	visibilityState: document.visibilityState,
	hidden: document.hidden,
	webkitHidden: document.webkitHidden,
	webkitVisibilityState: document.webkitVisibilityState,
}))()`;

const INSTALL_EVENTS = `//!world=main
(() => {
	window.__activityEvents = [];
	for (const type of ["focus", "blur"]) {
		window.addEventListener(type, () => window.__activityEvents.push(type));
	}
	document.addEventListener("visibilitychange", () => window.__activityEvents.push(document.visibilityState));
})()`;

const READ_EVENTS = `//!world=main
window.__activityEvents`;

const fixture = browserFixture();

const probe = (scripts: string) => fixture.probe<ActivityReport>(PROBE, [scripts]);

const openPage = (scripts: string) => fixture.open([scripts]);

async function readState(page: Page): Promise<FocusState> {
	return (await page.evaluate(READ_STATE)) as FocusState;
}

async function installEvents(page: Page): Promise<void> {
	await page.evaluate(INSTALL_EVENTS);
}

async function resetEvents(page: Page): Promise<void> {
	await page.evaluate(`//!world=main\nwindow.__activityEvents = []`);
}

async function readEvents(page: Page): Promise<string[]> {
	return (await page.evaluate(READ_EVENTS)) as string[];
}

/** Polls a page-side read until the browser has settled into the visibility state the step expects. */
async function waitFor<T>(read: () => Promise<T>, settled: (value: T) => boolean, label: string): Promise<T> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		const value = await read();
		if (settled(value)) return value;
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(25);
	}
}

function waitForEvents(page: Page, tab: "patched" | "native", state: "hidden" | "visible", focus?: "focus" | "blur") {
	return waitFor(
		() => readEvents(page),
		events => events.includes(state) && (!focus || events.includes(focus)),
		`${tab} tab to emit visibilitychange:${state}${focus ? ` and ${focus}` : ""}`,
	);
}

/** Every visibility view of the document must tell the same story as `visibilityState`. */
const visible: FocusState = {
	hasFocus: true,
	visibilityState: "visible",
	hidden: false,
	webkitHidden: false,
	webkitVisibilityState: "visible",
};

describe.skipIf(!fixture.available)("stealth activity patch", () => {
	it("keeps native getter and function descriptors, metadata and source across realms", async () => {
		const patched = await probe(PATCH);
		const native = await probe(CONTROL);
		expect(patched.prototype).toEqual({
			documentPrototype: true,
			ownHasFocus: false,
			ownVisibilityState: false,
			documentPrototypeSlot: true,
			htmlDocumentSlot: false,
		});
		expect(patched.getters.map(getter => getter.key)).toEqual([...VISIBILITY_GETTERS]);
		for (const [index, getter] of patched.getters.entries()) {
			const name = `get ${getter.key}`;
			const source = `function ${name}() { [native code] }`;
			expect(getter).toMatchObject({
				name,
				length: 0,
				ownKeys: ["length", "name"],
				protoIsFunctionPrototype: true,
				instanceOfFunction: true,
				descriptor: native.getters[index].descriptor,
				maskedSource: source,
				realmGetterSource: source,
			});
			expect(getter.pristineSource).toContain("[native code]");
		}
		const source = "function hasFocus() { [native code] }";
		expect(patched.hasFocus).toMatchObject({
			name: "hasFocus",
			length: 0,
			ownKeys: ["length", "name"],
			protoIsFunctionPrototype: true,
			instanceOfFunction: true,
			descriptor: native.hasFocus.descriptor,
			maskedSource: source,
			realmOwnSource: source,
			pristineSource: expect.stringContaining("[native code]"),
		});
		expect(patched.toString.descriptor).toEqual(native.toString.descriptor);
		expect(patched.toString.maskedSource).toBe("function toString() { [native code] }");
	}, 30_000);

	it("keeps reporting visible while native visibility and supported focus events still fire", async () => {
		const patched = await openPage(PATCH);
		const native = await openPage(CONTROL);
		try {
			await native.bringToFront();
			// A headless window can switch tabs without receiving OS focus. Only the unpatched
			// control can tell whether this switch should also deliver window focus events.
			const initial = await waitFor(
				() => readState(native),
				state => state.visibilityState === "visible",
				"native tab to be visible",
			);
			await installEvents(patched);
			await installEvents(native);

			await patched.bringToFront();
			const first = await waitForEvents(native, "native", "hidden", initial.hasFocus ? "blur" : undefined);
			expect((await readState(native)).hasFocus).toBe(false);
			expect(await readState(patched)).toEqual(visible);

			await resetEvents(patched);
			await resetEvents(native);
			await native.bringToFront();
			const returned = await waitForEvents(
				native,
				"native",
				"visible",
				first.includes("blur") ? "focus" : undefined,
			);
			const focused = returned.includes("focus") || (await readState(native)).hasFocus;
			if (focused) {
				await waitForEvents(native, "native", "visible", "focus");
				expect(await readState(native)).toEqual(visible);
			}
			expect(await waitForEvents(patched, "patched", "visible", focused ? "blur" : undefined)).not.toContain(
				"hidden",
			);
			expect(await readState(patched)).toEqual(visible);

			await resetEvents(patched);
			await resetEvents(native);
			await patched.bringToFront();
			await waitForEvents(native, "native", "hidden", focused ? "blur" : undefined);
			expect((await readState(native)).hasFocus).toBe(false);
			expect(await waitForEvents(patched, "patched", "visible", focused ? "focus" : undefined)).not.toContain(
				"hidden",
			);
			expect(await readState(patched)).toEqual(visible);
		} finally {
			await patched.close();
			await native.close();
		}
	}, 30_000);
});
