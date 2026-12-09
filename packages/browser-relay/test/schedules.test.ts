import { expect, it } from "bun:test";
import {
	type OverlayCommand,
	type RpcSessionInfo,
	type Schedule,
	SETTINGS_KEY,
	SHORTCUTS_KEY,
	type Shortcut,
	type TabActivity,
	type WorkerContext,
} from "../extension/messages";
import { setActivity } from "../extension/worker/overlay-host";
import { installSchedules, nextRunAt, planSchedule } from "../extension/worker/schedules";
import { preserveChrome } from "./helpers/Ubrowserrel1";

const local = (year: number, month: number, day: number, hour = 0, minute = 0) =>
	new Date(year, month - 1, day, hour, minute).getTime();

it("fires a valid one-off date only in the future and rejects an impossible date", () => {
	const schedule: Schedule = { kind: "once", date: "2028-02-29", time: "08:15" };
	const at = local(2028, 2, 29, 8, 15);
	expect(nextRunAt(schedule, at - 1)).toBe(at);
	expect(nextRunAt(schedule, at)).toBeUndefined();
	expect(nextRunAt({ ...schedule, date: "2027-02-29" }, local(2027, 1, 1))).toBeUndefined();
});

it.each<[Schedule, number]>([
	[{ kind: "daily", time: "09:00" }, 21],
	[{ kind: "weekly", weekday: 5, time: "09:00" }, 27],
	[{ kind: "weekly", weekday: 0, time: "09:00" }, 22],
])("advances %j from Friday at 09:00 to the %dth", (schedule, day) => {
	expect(nextRunAt(schedule, local(2026, 11, 20, 9))).toBe(local(2026, 11, day, 9));
});

it("clamps a monthly 31st, then restores the requested day and rolls the year", () => {
	const schedule: Schedule = { kind: "monthly", day: 31, time: "08:00" };
	expect(nextRunAt(schedule, local(2027, 1, 31, 9))).toBe(local(2027, 2, 28, 8));
	expect(nextRunAt(schedule, local(2027, 2, 28, 8))).toBe(local(2027, 3, 31, 8));
	expect(nextRunAt(schedule, local(2027, 12, 31, 8))).toBe(local(2028, 1, 31, 8));
});

it("clamps an annual leap day in an ordinary year and restores it in a leap year", () => {
	const schedule: Schedule = { kind: "yearly", month: 2, day: 29, time: "11:30" };
	const ordinary = local(2027, 2, 28, 11, 30);
	expect(nextRunAt(schedule, local(2027, 1, 1))).toBe(ordinary);
	expect(nextRunAt(schedule, ordinary)).toBe(local(2028, 2, 29, 11, 30));
});

it("shifts through spring's missing time and does not run twice in fall's repeated hour", () => {
	const previous = process.env.TZ;
	process.env.TZ = "America/New_York";
	try {
		const spring: Schedule = { kind: "daily", time: "02:30" };
		const gap = Date.parse("2026-03-08T07:30:00Z");
		expect(nextRunAt(spring, Date.parse("2026-03-08T05:00:00Z"))).toBe(gap);
		expect(nextRunAt(spring, gap)).toBe(Date.parse("2026-03-09T06:30:00Z"));
		const fall: Schedule = { kind: "weekly", weekday: 0, time: "01:30" };
		expect(nextRunAt(fall, Date.parse("2026-11-01T04:00:00Z"))).toBe(Date.parse("2026-11-01T05:30:00Z"));
		expect(nextRunAt(fall, Date.parse("2026-11-01T06:00:00Z"))).toBe(Date.parse("2026-11-08T06:30:00Z"));
	} finally {
		if (previous === undefined) delete process.env.TZ;
		else process.env.TZ = previous;
	}
});

it("catches up an overdue recurring or once schedule exactly once", () => {
	const now = local(2026, 11, 20, 17);
	const missed = local(2026, 11, 1, 9);
	const daily: Schedule = { kind: "daily", time: "09:00" };
	const first = planSchedule(daily, now, missed);
	expect(first).toEqual({ due: true, nextAt: local(2026, 11, 21, 9) });
	expect(planSchedule(daily, now, first.nextAt)).toEqual({ due: false, nextAt: first.nextAt });
	const once: Schedule = { kind: "once", date: "2026-11-01", time: "09:00" };
	expect(planSchedule(once, now, missed)).toEqual({ due: true, nextAt: undefined });
	expect(planSchedule(once, now)).toEqual({ due: false, nextAt: undefined });
});

type RunShortcut = (request: { shortcutId: string }) => Promise<RpcSessionInfo>;

interface Harness {
	run: RunShortcut;
	delivered: { tabId: number; activity: TabActivity; role: "main" | "secondary" }[];
	notices: string[];
	stored: Record<string, unknown>;
	/** Settles only after the shortcut's storage write and notification have finished. */
	settled: Promise<void>;
	restore: () => void;
}

/** One scheduled run through a real overlay-host `setActivity`, so the assertions see delivered tags/Stop. */
function startHarness(options: { tabId: number; failOpen?: boolean; onPrompt?: () => Promise<void> }): Harness {
	const restoreChrome = preserveChrome();
	const shortcut: Shortcut = { id: "nightly-1", name: "nightly", prompt: "ship it", uses: 0, createdAt: 0 };
	const stored: Record<string, unknown> = { [SHORTCUTS_KEY]: [shortcut], [SETTINGS_KEY]: {} };
	const delivered: Harness["delivered"] = [];
	const notices: string[] = [];
	const settled = Promise.withResolvers<void>();
	let storageDone = false;
	let noticeDone = false;
	const markSettled = () => {
		if (storageDone && noticeDone) settled.resolve();
	};
	let run: RunShortcut | undefined;
	let rpcListener: ((sessionKey: string, line: string) => void) | undefined;

	Reflect.set(globalThis, "chrome", {
		storage: {
			local: {
				get: async (key: string) => ({ [key]: stored[key] }),
				set: async (values: Record<string, unknown>) => {
					Object.assign(stored, values);
					storageDone = true;
					markSettled();
				},
				onChanged: { addListener: () => {} },
			},
			session: { get: async () => ({}), set: async () => {} },
		},
		tabs: {
			create: async () => ({ id: options.tabId }),
			get: async (tabId: number) => ({ id: tabId, windowId: 1, groupId: 5, pinned: false }),
			group: async () => 5,
			getZoom: async () => 1,
			query: async () => [7, 8, 17, 18, 19, 27, 37, 38].map(id => ({ id, groupId: 5 })),
			update: async () => ({}),
			sendMessage: async (tabId: number, command: OverlayCommand) => {
				if (command.omp === "overlay" && command.op === "activity") {
					delivered.push({ tabId, activity: command.activity, role: command.role });
				}
				return true;
			},
		},
		tabGroups: { get: async () => null, update: async () => {} },
		alarms: {
			onAlarm: { addListener: () => {} },
			getAll: async () => [],
			clear: async () => {},
			create: async () => {},
		},
		runtime: { onStartup: { addListener: () => {} } },
		notifications: {
			create: async (_id: string, detail: { title: string }) => {
				notices.push(detail.title);
				noticeDone = true;
				markSettled();
				return "notice";
			},
			onClicked: { addListener: () => {} },
			clear: async () => {},
		},
	});

	const ctx = {
		emit: () => {},
		handle: (op: string, handler: unknown) => {
			if (op === "runShortcut") run = handler as RunShortcut;
		},
		tabContext: async () => ({
			tabId: options.tabId,
			windowId: 1,
			groupId: 5,
			url: "https://example.com",
			title: "nightly",
			viewport: { width: 800, height: 600 },
			targetId: "target",
		}),
		openRpcSession: async () => {
			if (options.failOpen) throw new Error("native host down");
			return { sessionKey: "sched-key", cwd: "~", title: "nightly", startedAt: 0, tabIds: [options.tabId] };
		},
		sendRpc: (sessionKey: string, line: string) => {
			const command = JSON.parse(line) as { id: string; type: string };
			if (command.type !== "prompt") return;
			void Promise.resolve(options.onPrompt?.()).then(() => {
				rpcListener?.(sessionKey, JSON.stringify({ id: command.id, type: "prompt_result", status: "completed" }));
			});
		},
		onRpcLine: (listener: (sessionKey: string, line: string) => void) => {
			rpcListener = listener;
			return () => {
				rpcListener = undefined;
			};
		},
		setActivity,
	} as unknown as WorkerContext;

	installSchedules(ctx);
	if (!run) throw new Error("runShortcut handler was not registered");
	return { run, delivered, notices, stored, settled: settled.promise, restore: restoreChrome };
}

it("a finished shortcut leaves a panel chat's tag and Stop on the tab", async () => {
	const h = startHarness({
		tabId: 7,
		onPrompt: () =>
			setActivity(7, {
				state: "working",
				session: "chat-B",
				canStop: true,
				owner: { kind: "rpc", sessionKey: "B" },
			}),
	});
	try {
		await h.run({ shortcutId: "nightly-1" });
		await h.settled;
		expect(h.delivered.some(d => d.activity.state === "idle")).toBe(false);
		const mainTag = h.delivered.filter(d => d.tabId === 7 && d.role === "main").at(-1);
		expect(mainTag?.activity).toMatchObject({
			state: "working",
			session: "chat-B",
			canStop: true,
			owner: { kind: "rpc", sessionKey: "B" },
		});
		expect(h.notices).toEqual(["omp · /nightly finished"]);
	} finally {
		h.restore();
	}
});

it("a group peer owned by another chat keeps its pill when the shortcut's owner ends", async () => {
	const h = startHarness({
		tabId: 17,
		onPrompt: () =>
			setActivity(19, {
				state: "working",
				session: "chat-B",
				canStop: true,
				owner: { kind: "rpc", sessionKey: "B" },
			}),
	});
	try {
		await h.run({ shortcutId: "nightly-1" });
		await h.settled;
		expect(h.delivered.some(d => d.tabId === 17 && d.role === "main" && d.activity.state === "idle")).toBe(true);
		expect(h.delivered.some(d => d.tabId === 18 && d.activity.state === "idle")).toBe(false);
		expect(h.delivered.filter(d => d.tabId === 18).at(-1)?.activity).toMatchObject({
			state: "working",
			owner: { kind: "rpc", sessionKey: "B" },
		});
	} finally {
		h.restore();
	}
});

it("an unowned idle still clears the tab and its group peers", async () => {
	const h = startHarness({ tabId: 37 });
	try {
		await h.run({ shortcutId: "nightly-1" });
		await h.settled;
		await setActivity(37, {
			state: "working",
			session: "chat-B",
			canStop: true,
			owner: { kind: "rpc", sessionKey: "B" },
		});
		h.delivered.length = 0;
		await setActivity(37, { state: "idle" });
		expect(h.delivered.filter(d => d.tabId === 37 && d.activity.state === "idle").length).toBe(1);
		expect(h.delivered.some(d => d.tabId === 38 && d.activity.state === "idle")).toBe(true);
	} finally {
		h.restore();
	}
});

it("a shortcut failing before its session opens emits no idle but records the failure", async () => {
	const h = startHarness({ tabId: 27, failOpen: true });
	try {
		await expect(h.run({ shortcutId: "nightly-1" })).rejects.toThrow("native host down");
		await h.settled;
		expect(h.delivered.some(d => d.activity.state === "idle")).toBe(false);
		expect(h.notices).toEqual(["omp · /nightly failed"]);
		expect((h.stored[SHORTCUTS_KEY] as Shortcut[])[0].lastRunError).toBe("native host down");
	} finally {
		h.restore();
	}
});
