{
	/* PRELUDE_ARGUMENTS */
	// Functions and RegExps nested in plain objects and arrays (`requests({filter: /x/})`) are encoded too.
	const encodeArg = (label, value) => {
		if (typeof value === "function") return { __omp_fn: serializeFunction(label, value) };
		if (value instanceof RegExp) return { __omp_re: { source: value.source, flags: value.flags } };
		if (Array.isArray(value)) return value.map(item => encodeArg(label, item));
		if (value !== null && typeof value === "object") {
			const prototype = Object.getPrototypeOf(value);
			if (prototype === Object.prototype || prototype === null) {
				return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encodeArg(label, item)]));
			}
		}
		return value;
	};
	const encodeArgs = (label, args) => {
		const trimmed = [...args];
		while (trimmed.length > 0 && trimmed[trimmed.length - 1] === undefined) trimmed.pop();
		return trimmed.map(value => encodeArg(label, value));
	};
	// `quiet`: the caller returns the structured value, so its listing (page URLs with tokens) is not printed.
	const invoke = async (action, options, quiet = false) => {
		const response = await globalThis.__omp_prelude__("browser", { ...options, action });
		if (!quiet && response && typeof response.text === "string" && response.text.length > 0) {
			globalThis.__omp_log__("log", response.text);
		}
		return response && typeof response.details === "object" && response.details !== null ? response.details : {};
	};
	// A printed `tab.observe()` result, or one left as a cell's last value, shows every element, one line each,
	// through util.inspect's custom hook; the object, `.elements` and every field stay as they are for code.
	// Nested in another value (a smaller `depth` than the top level's), the same lines sit inside brackets, so
	// the outer value's keys stay apart. An unlimited `depth` (`null`, `Infinity`) is the same at every level, so
	// the bracketed form is used there too. The top-level form ends with a newline, so a further `print`
	// argument starts a line of its own instead of reading as fields of the last element.
	//
	// The short form is only for an observation whose objects are all as `observe()` returned them: `snapshot`
	// records each one's prototype chain and own properties, and `untouched` compares those, reading nothing but
	// recorded objects' own descriptors. Anything Eval code changed (a field, a getter, a Proxy, a prototype) is
	// therefore never read or run here: that observation goes to plain inspect, with no cut at 100 items.
	const inspectCustom = Symbol.for("nodejs.util.inspect.custom");
	const knownElementKeys = new Set(["id", "role", "name", "value", "description", "keyshortcuts", "states"]);
	const snapshot = root => {
		const records = [];
		const seen = new Set();
		const visit = (value, inherited = false) => {
			if (value === null || typeof value !== "object" || seen.has(value)) return;
			seen.add(value);
			const keys = Reflect.ownKeys(value);
			const properties = keys.map(key => Object.getOwnPropertyDescriptor(value, key));
			const prototype = Object.getPrototypeOf(value);
			records.push({ object: value, prototype, keys, properties, inherited });
			visit(prototype, true);
			if (!inherited) for (const property of properties) visit(property.value);
		};
		visit(root);
		return records;
	};
	const untouched = records => {
		for (const { object, prototype, keys, properties, inherited } of records) {
			const now = Reflect.ownKeys(object);
			if (Object.getPrototypeOf(object) !== prototype || now.length !== keys.length) return false;
			for (let at = 0; at < keys.length; at++) {
				const was = properties[at];
				const is = now[at] === keys[at] && Object.getOwnPropertyDescriptor(object, keys[at]);
				if (!is) return false;
				if (inherited) {
					if (is.get !== was.get || is.set !== was.set || is.writable !== was.writable) return false;
					if (is.configurable !== was.configurable) return false;
				} else if (!("value" in is)) return false;
				if (!Object.is(is.value, was.value) || is.enumerable !== was.enumerable) return false;
			}
		}
		return true;
	};
	const plain = { depth: null, compact: true, breakLength: Infinity, maxArrayLength: null, maxStringLength: null };
	const showField = (value, inspect) =>
		typeof value === "string" ? JSON.stringify(value) : inspect(value, { ...plain, customInspect: false });
	const elementLine = (entry, inspect) => {
		if (entry === null || typeof entry !== "object") return showField(entry, inspect);
		// Own fields only: one this element lacks is not looked up on a prototype Eval code can reach.
		const element = Object.assign(Object.create(null), entry);
		const role = element.role;
		let line = `[${showField(element.id, inspect)}] ${typeof role === "string" && /^\S+$/.test(role) ? role : showField(role, inspect)}`;
		// States before the free text, so the output's column cap cuts the text first.
		if (Array.isArray(element.states) && element.states.length > 0) line += ` ${element.states.join(" ")}`;
		for (const key of ["name", "value", "description", "keyshortcuts"]) {
			if (element[key] !== undefined)
				line += ` ${key === "name" ? "" : `${key}=`}${showField(element[key], inspect)}`;
		}
		for (const [key, value] of Object.entries(element)) {
			if (!knownElementKeys.has(key) && value !== undefined) line += ` ${key}=${showField(value, inspect)}`;
		}
		return line;
	};
	const withPrintForm = observation => {
		if (observation === null || typeof observation !== "object" || !Array.isArray(observation.elements)) {
			return observation;
		}
		const elements = observation.elements;
		let records = [];
		const printAs = (target, open, close, rows) =>
			Object.defineProperty(target, inspectCustom, {
				value(depth, options, inspect) {
					// Reached through another object (inherited, or copied onto it): that object prints itself.
					if (this !== target) return this;
					if (!untouched(records)) {
						return inspect(target, { ...options, depth, customInspect: false, maxArrayLength: null });
					}
					const lines = rows(inspect);
					if (lines.length === 0) return `${open}${close}`;
					return Number.isFinite(depth) && depth === options.depth
						? `${lines.join("\n")}\n`
						: [open, ...lines.map(line => `  ${line}`), close].join("\n");
				},
			});
		printAs(elements, "[", "]", inspect => elements.map(element => elementLine(element, inspect)));
		printAs(observation, "Observation {", "}", inspect => {
			const lines = [];
			for (const [key, value] of Object.entries(observation)) {
				if (key !== "elements" && key !== "filter" && value !== undefined) {
					lines.push(`${key}: ${showField(value, inspect)}`);
				}
			}
			const filter = observation.filter;
			const summary = filter ? ` (filter ${filter.label}: ${elements.length} of ${filter.total} elements)` : "";
			lines.push(`elements (${elements.length}; tab.id(n) acts on [n])${summary}:`);
			for (const element of elements) lines.push(elementLine(element, inspect));
			return lines;
		});
		records = snapshot(observation);
		return observation;
	};
	const callValue = async (name, chain) => {
		const details = await invoke("call", { name, chain });
		return details.value;
	};
	const directMethods = [
		"url",
		"title",
		"goto",
		"back",
		"forward",
		"reload",
		"pushState",
		"frames",
		"dialog",
		"handleDialog",
		"setDialogs",
		"pageDialogs",
		"ariaSnapshot",
		"a11y",
		"webmcpList",
		"webmcpInvoke",
		"webmcpEvents",
		"screenshot",
		"diffScreenshot",
		"pdf",
		"extract",
		"click",
		"dblclick",
		"hover",
		"focus",
		"check",
		"uncheck",
		"keyDown",
		"keyUp",
		"mouseMove",
		"mouseDown",
		"mouseUp",
		"clickAt",
		"wheel",
		"highlight",
		"type",
		"fill",
		"press",
		"scroll",
		"drag",
		"scrollIntoView",
		"select",
		"form",
		"uploadFile",
		"waitForUrl",
		"text",
		"html",
		"value",
		"attr",
		"count",
		"box",
		"styles",
		"isVisible",
		"isEnabled",
		"isChecked",
		"waitForText",
		"evaluate",
		"waitFor",
		"waitForSelector",
		"emulate",
		"devices",
		"clipboardRead",
		"clipboardWrite",
		"clipboardCopy",
		"clipboardPaste",
		"cookies",
		"setCookies",
		"clearCookies",
		"storage",
		"setStorage",
		"clearStorage",
		"saveState",
		"loadState",
		"addInitScript",
		"removeInitScript",
		"initScripts",
		"waitForDownload",
		"downloads",
		"fetchFile",
		"clearConsole",
		"traceStart",
		"traceStop",
		"profileStart",
		"profileStop",
		"metrics",
		"route",
		"unroute",
		"routes",
		"requests",
		"request",
		"clearRequests",
		"harStart",
		"harStop",
		"allowedDomains",
		"vitals",
		"reactEnable",
		"reactTree",
		"reactInspect",
		"reactRenders",
		"reactSuspense",
		"recordStart",
		"recordStop",
		"recordRestart",
		"recording",
	];
	const elementMethods = [
		"click",
		"dblclick",
		"check",
		"uncheck",
		"highlight",
		"type",
		"fill",
		"press",
		"hover",
		"focus",
		"select",
		"uploadFile",
		"scrollIntoView",
		"boundingBox",
		"isVisible",
		"isHidden",
		"text",
		"html",
		"value",
		"attr",
		"styles",
		"isEnabled",
		"isChecked",
		"evaluate",
	];
	const frameMethods = [
		"click",
		"fill",
		"type",
		"press",
		"text",
		"html",
		"value",
		"attr",
		"count",
		"isVisible",
		"ariaSnapshot",
		"evaluate",
		"waitFor",
		"waitForSelector",
		"screenshot",
	];
	// `console()` and `errors()` answer `{ entries, nextSeq, dropped }`; array methods, `length` and
	// iteration on it say to read `.entries` instead of failing with "is not a function" or `undefined`.
	const arrayMembers = [
		"slice",
		"filter",
		"map",
		"forEach",
		"find",
		"findLast",
		"some",
		"every",
		"reduce",
		"at",
		"includes",
		"join",
		"flatMap",
		"sort",
		"toSorted",
		"reverse",
		"concat",
		"indexOf",
		"findIndex",
		"copyWithin",
		"fill",
		"findLastIndex",
		"flat",
		"keys",
		"lastIndexOf",
		"pop",
		"push",
		"reduceRight",
		"shift",
		"splice",
		"toReversed",
		"toSpliced",
		"unshift",
		"values",
		"with",
	];
	// Playwright and Puppeteer names a tab does not have: calling one says what does the job here, instead of
	// failing with "tab.wait is not a function".
	const waitInstead =
		'pause with await Bun.sleep(ms); wait for the page with tab.waitFor(selector), tab.waitForText(text) or tab.waitForUrl(pattern); for network idle pass { waitUntil: "networkidle0" } to tab.goto(url, …) or wait_until to browser.open';
	const missingTabMembers = {
		wait: waitInstead,
		waitForTimeout: waitInstead,
		waitForLoadState: waitInstead,
		waitForURL: "did you mean tab.waitForUrl(pattern)?",
		navigate: "did you mean tab.goto(url)?",
		$: "act on a selector directly (tab.click(selector), tab.text(selector), tab.count(selector)), or use page.$(selector) inside tab.run",
		$$: "act on a selector directly (tab.click(selector), tab.text(selector), tab.count(selector)), or use page.$$(selector) inside tab.run",
		on: "a tab emits no events; read what the page did with tab.console(), tab.errors() and tab.requests(), or wait with tab.waitForText(text) or tab.waitForUrl(pattern)",
		setExtraHTTPHeaders: "did you mean tab.emulate({ headers })?",
	};
	const captureResult = (method, result) => {
		if (result === null || typeof result !== "object" || !Array.isArray(result.entries)) return result;
		const readEntries = member =>
			new TypeError(
				`tab.${method}() returns { entries, nextSeq, dropped }, not an array, so it has no ${member}; read its entries: (await tab.${method}()).entries${member.startsWith(".") ? member : ""}`,
			);
		for (const member of arrayMembers) {
			Object.defineProperty(result, member, {
				value: () => {
					throw readEntries(`.${member}()`);
				},
			});
		}
		Object.defineProperty(result, "length", {
			get: () => {
				throw readEntries(".length");
			},
		});
		Object.defineProperty(result, Symbol.iterator, {
			value: () => {
				throw readEntries("iterator");
			},
		});
		return result;
	};
	const makeElement = (name, handleMethod, handleArgs) => {
		const element = {};
		const renderedArgs = handleArgs.map(value => JSON.stringify(value)).join(", ");
		element.toString = () => `<element tab.${handleMethod}(${renderedArgs}) on ${name}>`;
		Object.defineProperty(element, inspectCustom, { value: element.toString });
		for (const method of elementMethods) {
			element[method] = (...args) =>
				callValue(name, [
					{ method: handleMethod, args: handleArgs },
					{ method, args: encodeArgs("tab helper argument", args) },
				]);
		}
		return Object.freeze(element);
	};
	const makeFrame = (name, selector) => {
		const frame = {};
		frame.toString = () => `<frame tab.frame(${JSON.stringify(selector)}) on ${name}>`;
		Object.defineProperty(frame, inspectCustom, { value: frame.toString });
		for (const method of frameMethods) {
			frame[method] = (...args) =>
				callValue(name, [
					{ method: "frame", args: encodeArgs("tab helper argument", [selector]) },
					{ method, args: encodeArgs("frame helper argument", args) },
				]);
		}
		return Object.freeze(frame);
	};
	// Option names each intent helper (`tab.act`, `tab.expect`) takes, mapped to the host call's parameter names.
	const intentOptions = {
		act: { fill: "fill", select: "select", threshold: "threshold", dryRun: "dry_run" },
		expect: { threshold: "threshold" },
	};
	const makeTab = name => {
		const tab = {};
		Object.defineProperty(tab, "name", { value: name, enumerable: true });
		tab.toString = () => `<tab ${name}>`;
		// `print(tab)` shows the handle, not its hundred-odd helper methods.
		Object.defineProperty(tab, inspectCustom, { value: tab.toString });
		for (const method of directMethods) {
			tab[method] = (...args) => callValue(name, [{ method, args: encodeArgs("tab helper argument", args) }]);
		}
		for (const method of ["console", "errors"]) {
			tab[method] = (...args) =>
				callValue(name, [{ method, args: encodeArgs("tab helper argument", args) }]).then(result =>
					captureResult(method, result),
				);
		}
		for (const member in missingTabMembers) {
			const hint = missingTabMembers[member];
			Object.defineProperty(tab, member, {
				value: () => {
					throw new TypeError(`tab.${member}() does not exist; ${hint}`);
				},
			});
		}
		tab.id = id => makeElement(name, "id", encodeArgs("tab helper argument", [id]));
		tab.ref = id => makeElement(name, "ref", encodeArgs("tab helper argument", [id]));
		tab.frame = selector => makeFrame(name, selector);
		tab.observe = (...args) =>
			callValue(name, [{ method: "observe", args: encodeArgs("tab helper argument", args) }]).then(withPrintForm);
		const intentCall = async (method, field, text, options) => {
			if (typeof text !== "string" || text.trim() === "") {
				throw new TypeError(`tab.${method}() expects a non-empty ${field} string`);
			}
			const opts = validateOptions(`tab.${method}`, options);
			const parameters = { name, [field]: text };
			for (const key in opts) {
				const parameter = intentOptions[method][key];
				if (parameter === undefined) {
					throw new TypeError(
						`tab.${method}() has no option "${key}"; it takes ${Object.keys(intentOptions[method]).join(", ")}`,
					);
				}
				if (opts[key] !== undefined) parameters[parameter] = opts[key];
			}
			const details = await invoke(method, parameters);
			return details.value;
		};
		tab.act = (intent, options) => intentCall("act", "intent", intent, options);
		tab.expect = (condition, options) => intentCall("expect", "condition", condition, options);
		tab.run = async (fnOrCode, options) => {
			if (typeof fnOrCode !== "function" && typeof fnOrCode !== "string") {
				throw new TypeError("tab.run() expects a function or code string");
			}
			if (typeof fnOrCode === "function" && Array.isArray(options)) {
				throw new TypeError(
					"tab.run() expects an options object; pass the function's arguments as { args: [...] }: tab.run(async ({ page }, url) => …, { args: [url] })",
				);
			}
			const opts = validateOptions("tab.run", options);
			const args = opts.args ?? [];
			if (typeof fnOrCode === "string" && (!Array.isArray(args) || args.length > 0)) {
				throw new TypeError("tab.run() passes args only to a function; a code string receives none");
			}
			if (!Array.isArray(args)) {
				throw new TypeError(
					"tab.run() args must be an array of the function's arguments after its scope: tab.run(async ({ page }, url) => …, { args: [url] })",
				);
			}
			const parameters = { name };
			if (opts.timeout !== undefined) parameters.timeout = opts.timeout;
			if (typeof fnOrCode === "function") {
				parameters.fn = serializeFunction("tab.run()", fnOrCode);
				parameters.args = encodeArgs("tab helper argument", args);
			} else {
				parameters.code = fnOrCode;
			}
			const details = await invoke("run", parameters);
			const value = details.value;
			const isObservation =
				typeof value?.url === "string" &&
				["width", "height"].every(key => typeof value.viewport?.[key] === "number") &&
				["x", "y", "width", "height", "scrollWidth", "scrollHeight"].every(
					key => typeof value.scroll?.[key] === "number",
				) &&
				Array.isArray(value.elements) &&
				value.elements.every(
					element =>
						typeof element?.id === "number" &&
						typeof element.role === "string" &&
						Array.isArray(element.states) &&
						element.states.every(state => typeof state === "string"),
				);
			return isObservation ? withPrintForm(value) : value;
		};
		tab.close = async options => {
			const opts = validateOptions("tab.close", options);
			await invoke("close", { ...opts, name });
		};
		return Object.freeze(tab);
	};
	const answerChromeDialog = async (id, button) => {
		if ((typeof id !== "string" && typeof id !== "number") || String(id).length === 0) {
			throw new TypeError("browser.answerChromeDialog() expects the popup id browser.chromeDialogs() listed");
		}
		if (typeof button !== "string" || button.trim().length === 0) {
			throw new TypeError('browser.answerChromeDialog() expects a button name, such as "Allow" or "Escape"');
		}
		const details = await invoke("answerChromeDialog", { dialog: String(id), button }, true);
		return details.value;
	};

	const remoteDebugging = /远程调试|remote debugging/i;
	const allowButton = /^(允许|allow)$/i;
	const nativeApp = (win, apps) => {
		const exe = apps.find(app => app.pid === win.pid && /\.exe$/i.test(app.path))?.path.split(/[\\/]/).pop()?.toLowerCase();
		if (exe) return { "msedge.exe": "edge-native", "chrome.exe": "chrome-native" }[exe];
		return { "Microsoft Edge": "edge-native", "Google Chrome": "chrome-native" }[win.app];
	};
	const requireManual = (url, reason) =>
		`${reason} 也可手动打开 ${url}，开启远程调试，并在浏览器的授权提示中点击“允许”。`;
	const waitForNativeControl = async read => {
		const deadline = performance.now() + 4000;
		do {
			const result = await read();
			if (result) return result;
			await Bun.sleep(100);
		} while (performance.now() < deadline);
	};
	const openNativeSettings = async (desktop, windows, apps, kind, url) => {
		const main = windows.find(win => win.focused && !remoteDebugging.test(win.title) && nativeApp(win, apps) === kind)
			?? windows.find(win => win.title && !remoteDebugging.test(win.title) && nativeApp(win, apps) === kind);
		if (!main) throw new Error("请先打开默认浏览器，并让浏览器窗口保持可见（不要最小化）。");
		const win = await desktop.window(main.id);
		const onSettingsPage = async () => {
			const entries = await win.find({ role: "edit" });
			for (const entry of entries) {
				if (/地址和搜索栏|地址栏|address and search bar|address bar/i.test(entry.title ?? "")) {
					const value = await entry.value();
					return value === url || value === url.replace(/^\w+:\/\//, "");
				}
			}
			return false;
		};
		const readCheckbox = async () => {
			if (!await onSettingsPage()) return undefined;
			const controls = (await win.find({ role: "checkbox" })).filter(el =>
				remoteDebugging.test(`${el.title ?? ""} ${el.description ?? ""}`),
			);
			if (controls.length !== 1) return undefined;
			const element = controls[0];
			const attributes = await element.attributes();
			const state = /(?:^|\(|;)\s*checked=(true|false)(?=;|\)|$)/i.exec(attributes.AriaProperties ?? "")?.[1];
			return { element, state: state?.toLowerCase() };
		};
		try {
			await win.press("ctrl+t");
			await win.type(url);
			await win.press("enter");
			const checkbox = await waitForNativeControl(readCheckbox);
			if (checkbox?.state === "true") throw new Error("远程调试已勾选，但浏览器连接仍不可用。");
			if (checkbox?.state !== "false") throw new Error("无法核对设置页地址和远程调试开关的状态，未更改开关。");
			await checkbox.element.click();
			if (!await waitForNativeControl(async () => (await readCheckbox())?.state === "true")) {
				throw new Error("未能确认远程调试开关已打开。");
			}
			if (!await onSettingsPage()) throw new Error("活动标签页已切换，未关闭设置页。");
			await win.press("ctrl+w");
		} catch (error) {
			throw new Error(requireManual(url, error.message), { cause: error });
		}
	};
	const approveNative = async (desktop, dialog, priorFocus, browserWindows, pending) => {
		const { id } = dialog;
		const win = await desktop.window(id);
		const buttons = async () => await win.find({ role: "button" });
		const isAllow = button => allowButton.test((button.title || button.description || "").trim());
		const popupOpen = async () => (await desktop.windows()).some(window => window.id === id);
		const focusAfterClose = async () => {
			if (await popupOpen()) return undefined;
			const current = await desktop.focusedWindow();
			if (!current) return undefined;
			if (current.id === priorFocus?.id && current.pid === priorFocus.pid) return current;
			return browserWindows.some(window => window.id === current.id && window.pid === current.pid) ? current : undefined;
		};
		const restoreAfterClose = async () => {
			const current = await focusAfterClose();
			if (!priorFocus || !current || current.id === priorFocus.id) return;
			const response = await globalThis.__omp_prelude__("computer", {
				action: "call",
				chain: [
					{ method: "window", args: [priorFocus.id] },
					{ method: "restoreFocus", args: [current.id, current.pid, priorFocus.pid] },
				],
			});
			if (response?.hasError) throw new Error(response.details?.error?.message ?? response.text);
			if (response?.text) globalThis.__omp_log__("log", response.text);
		};
		const confirm = async send => {
			try {
				await send();
			} catch (error) {
				// Windows reports a focus change when Enter closes the foreground dialog itself.
				// Accept that delivery only if the dialog really closed and focus is on its browser or the original window.
				// The pending CDP request still has to succeed; never resend input after this error.
				if (!/^InputFailed:/.test(error.message) ||
					!error.message.includes("foreground changed during takeover") || !await focusAfterClose()) throw error;
			}
		};
		if (!(await waitForNativeControl(async () => (await buttons()).filter(isAllow).length === 1 || !pending()))) {
			throw new Error("未能找到授权弹窗的‘允许’按钮。");
		}
		for (let step = 0; step < 4 && pending(); step++) {
			const controls = await buttons();
			if (controls.filter(isAllow).length !== 1) break;
			if (controls.some(button => button.focused && isAllow(button))) {
				if (!pending()) return;
				await confirm(() => win.press("enter"));
				await Bun.sleep(200);
				if (pending() && await popupOpen()) {
					const allowed = (await buttons()).filter(isAllow);
					if (allowed.length === 1 && allowed[0].focused && pending()) {
						await confirm(() => allowed[0].click());
						await Bun.sleep(200);
					}
				}
				await restoreAfterClose();
				return;
			}
			if (step < 3 && pending()) await win.press("tab");
		}
		if (pending()) throw new Error("无法核对授权弹窗的焦点是否在‘允许’按钮，未确认授权。");
	};
	const connectNative = async options => {
		if (process.platform !== "win32") throw new Error("browser.connectNative() 仅支持 Windows。");
		const opts = validateOptions("browser.connectNative", options);
		if (Object.keys(opts).some(key => !["url", "name", "timeout"].includes(key)) ||
			(opts.url !== undefined && typeof opts.url !== "string") ||
			(opts.name !== undefined && (typeof opts.name !== "string" || !opts.name)) ||
			(opts.timeout !== undefined && !Number.isFinite(opts.timeout))) {
			throw new TypeError("browser.connectNative() accepts only { url?: string, name?: string, timeout?: number }.");
		}
		const resolution = opts.timeout === undefined ? {} : { timeout: opts.timeout };
		const { value: { kind, endpointLive, inspectUrl }, nativeTimeout: timeout } = await invoke("resolveNative", resolution, true);
		const desktop = globalThis.computer;
		const manual = requireManual(inspectUrl, "当前会话没有启用 computer，且无可复用的浏览器连接。请先运行 /computer 再重试。");
		if (!desktop) {
			if (!endpointLive) throw new Error(manual);
			try {
				await invoke("targets", { app: kind, timeout: 3, reuseNative: true }, true);
			} catch (error) {
				throw new Error(`${manual} 短时连接等待已停止；若其他会话仍在等待，请在浏览器手动确认。`, { cause: error });
			}
		} else {
			const windows = await desktop.windows();
			const priorFocus = windows.find(win => win.focused);
			const apps = await desktop.apps.list({ runningOnly: true });
			const oldDialogs = new Set(windows.filter(win => remoteDebugging.test(win.title)).map(win => win.id));
			if (!endpointLive) {
				await openNativeSettings(desktop, windows, apps, kind, inspectUrl);
				const current = await waitForNativeControl(async () => {
					const resolved = await invoke("resolveNative", { app: kind, timeout }, true);
					return resolved.value.endpointLive;
				});
				if (!current) throw new Error(requireManual(inspectUrl, "开关已开，但浏览器调试连接仍不可用。"));
			}
			const nativeAttempt = crypto.randomUUID();
			let pending = true;
			const attempt = invoke("targets", { app: kind, timeout, nativeAttempt }, true).then(
				() => { pending = false; return { ok: true }; },
				error => { pending = false; return { ok: false, error }; },
			);
			try {
				while (pending) {
					const dialogs = (await desktop.windows()).filter(win => !oldDialogs.has(win.id)
						&& remoteDebugging.test(win.title) && nativeApp(win, apps) === kind);
					if (!pending) break;
					if (dialogs.length > 1) throw new Error("找到多个新授权弹窗，无法确认哪一个属于本次调用，未点击。");
					if (dialogs.length === 1) {
						const dialog = dialogs[0];
						const owners = windows.filter(win => win.pid === dialog.pid && !oldDialogs.has(win.id)
							&& nativeApp(win, apps) === kind);
						await approveNative(desktop, dialog, priorFocus, owners, () => pending);
						break;
					}
					await Bun.sleep(100);
				}
				const result = await attempt;
				if (!result.ok) throw result.error;
			} catch (error) {
				if (pending) {
					await invoke("cancelNative", { nativeAttempt }, true);
					await attempt;
				}
				throw new Error(requireManual(inspectUrl, `${endpointLive ? "" : "开关已开，但"}连接未完成：${error.message}`), { cause: error });
			}
		}
		const details = await invoke("open", {
			app: kind,
			reuseNative: true,
			...(opts.url === undefined ? {} : { url: opts.url }),
			...(opts.name === undefined ? {} : { name: opts.name }),
		});
		return makeTab(details.name);
	};
	globalThis.browser = Object.freeze({
		connectNative,
		async open(options) {
			if (typeof options === "string") {
				throw new TypeError(
					"browser.open() expects an options object; pass the URL inside it: browser.open({ url, name })",
				);
			}
			const opts = validateOptions("browser.open", options);
			const details = await invoke("open", opts);
			return makeTab(typeof details.name === "string" ? details.name : (opts.name ?? "main"));
		},
		tab(name = "main") {
			if (typeof name !== "string" || name.length === 0) {
				throw new TypeError("browser.tab() expects a tab name");
			}
			return makeTab(name);
		},
		async tabs() {
			const details = await invoke("tabs", {}, true);
			return Array.isArray(details.value) ? details.value : [];
		},
		async targets(options) {
			const details = await invoke("targets", validateOptions("browser.targets", options), true);
			return Array.isArray(details.value) ? details.value : [];
		},
		async chromeDialogs() {
			const details = await invoke("chromeDialogs", {}, true);
			const dialogs = Array.isArray(details.value) ? details.value : [];
			return dialogs.map(dialog =>
				Object.defineProperty(dialog, "answer", { value: button => answerChromeDialog(dialog.id, button) }),
			);
		},
		answerChromeDialog,
		async allowDownloads(origin) {
			if (typeof origin !== "string" || origin.length === 0) {
				throw new TypeError('browser.allowDownloads() expects a site, such as "https://bank.example"');
			}
			const details = await invoke("allowDownloads", { origin });
			return Array.isArray(details.value) ? details.value : [];
		},
		async close(options) {
			await invoke("close", validateOptions("browser.close", options));
		},
	});
}
