def _make_browser():
    import asyncio
    import math
    import re
    import sys
    import time
    import uuid

    def _require_name(name, label):
        if not isinstance(name, str) or not name:
            raise TypeError(f"{label} expects a tab name")
        return name

    def _encode_arg(value):
        if isinstance(value, re.Pattern):
            if not isinstance(value.pattern, str):
                raise TypeError("browser helpers require regular expressions with string patterns")
            flags = ""
            if value.flags & re.IGNORECASE:
                flags += "i"
            if value.flags & re.MULTILINE:
                flags += "m"
            if value.flags & re.DOTALL:
                flags += "s"
            return {"__omp_re": {"source": value.pattern, "flags": flags}}
        # Patterns nested in dicts and lists (`requests(filter=re.compile(...))` inside options) are encoded too.
        if isinstance(value, dict):
            return {key: _encode_arg(item) for key, item in value.items()}
        if isinstance(value, (list, tuple)):
            return [_encode_arg(item) for item in value]
        return value

    def _arguments(args, kwargs):
        options = {
            key: _encode_arg(value)
            for key, value in kwargs.items()
            if value is not None
        }
        values = list(args)
        # Trailing `None`s are dropped as omitted arguments, but not when keyword options follow:
        # `ariaSnapshot(None, interactive=True)` must keep the options in the second slot.
        if not options:
            while values and values[-1] is None:
                values.pop()
        values = [_encode_arg(value) for value in values]
        if options:
            values.append(options)
        return values

    # `quiet`: the caller returns the structured value, so its listing (page URLs with tokens) is not printed.
    async def _invoke(action, options, quiet=False):
        response = await _omp_prelude(
            "browser",
            {
                **{
                    key: value
                    for key, value in options.items()
                    if value is not None
                },
                "action": action,
            },
        )
        if not isinstance(response, dict):
            raise RuntimeError("browser returned an invalid response")
        text = response.get("text")
        if not quiet and isinstance(text, str) and text:
            print(text)
        details = response.get("details")
        if not isinstance(details, dict):
            raise RuntimeError("browser returned invalid response details")
        return details

    async def _call(name, chain):
        details = await _invoke("call", {"name": name, "chain": chain})
        return details.get("value")

    class _Element:
        __slots__ = ("_name", "_handle_method", "_handle_value")

        def __init__(self, name, handle_method, handle_value):
            self._name = name
            self._handle_method = handle_method
            self._handle_value = handle_value

        def __repr__(self):
            return (
                f"<browser.Element tab={self._name!r} "
                f"{self._handle_method}={self._handle_value!r}>"
            )

        async def _method(self, method, args, kwargs):
            return await _call(
                self._name,
                [
                    {"method": self._handle_method, "args": [self._handle_value]},
                    {"method": method, "args": _arguments(args, kwargs)},
                ],
            )

        async def click(self, *args, **kwargs):
            return await self._method("click", args, kwargs)

        async def dblclick(self, *args, **kwargs):
            return await self._method("dblclick", args, kwargs)

        async def check(self, *args, **kwargs):
            return await self._method("check", args, kwargs)

        async def uncheck(self, *args, **kwargs):
            return await self._method("uncheck", args, kwargs)

        async def highlight(self, *args, **kwargs):
            return await self._method("highlight", args, kwargs)

        async def type(self, *args, **kwargs):
            return await self._method("type", args, kwargs)

        async def fill(self, *args, **kwargs):
            return await self._method("fill", args, kwargs)

        async def press(self, *args, **kwargs):
            return await self._method("press", args, kwargs)

        async def hover(self, *args, **kwargs):
            return await self._method("hover", args, kwargs)

        async def focus(self, *args, **kwargs):
            return await self._method("focus", args, kwargs)

        async def select(self, *args, **kwargs):
            return await self._method("select", args, kwargs)

        async def uploadFile(self, *args, **kwargs):
            return await self._method("uploadFile", args, kwargs)

        async def scrollIntoView(self, *args, **kwargs):
            return await self._method("scrollIntoView", args, kwargs)

        async def boundingBox(self, *args, **kwargs):
            return await self._method("boundingBox", args, kwargs)

        async def isVisible(self, *args, **kwargs):
            return await self._method("isVisible", args, kwargs)

        async def isHidden(self, *args, **kwargs):
            return await self._method("isHidden", args, kwargs)

        async def text(self, *args, **kwargs):
            return await self._method("text", args, kwargs)

        async def html(self, *args, **kwargs):
            return await self._method("html", args, kwargs)

        async def value(self, *args, **kwargs):
            return await self._method("value", args, kwargs)

        async def attr(self, *args, **kwargs):
            return await self._method("attr", args, kwargs)

        async def styles(self, *args, **kwargs):
            return await self._method("styles", args, kwargs)

        async def isEnabled(self, *args, **kwargs):
            return await self._method("isEnabled", args, kwargs)

        async def isChecked(self, *args, **kwargs):
            return await self._method("isChecked", args, kwargs)

        async def evaluate(self, *args, **kwargs):
            return await self._method("evaluate", args, kwargs)

    class _Frame:
        __slots__ = ("_name", "_selector")

        def __init__(self, name, selector):
            self._name = name
            self._selector = selector

        def __repr__(self):
            return f"<browser.Frame tab={self._name!r} selector={self._selector!r}>"

        async def _method(self, method, args, kwargs):
            return await _call(
                self._name,
                [
                    {"method": "frame", "args": [self._selector]},
                    {"method": method, "args": _arguments(args, kwargs)},
                ],
            )

        async def click(self, *args, **kwargs):
            return await self._method("click", args, kwargs)

        async def fill(self, *args, **kwargs):
            return await self._method("fill", args, kwargs)

        async def type(self, *args, **kwargs):
            return await self._method("type", args, kwargs)

        async def press(self, *args, **kwargs):
            return await self._method("press", args, kwargs)

        async def text(self, *args, **kwargs):
            return await self._method("text", args, kwargs)

        async def html(self, *args, **kwargs):
            return await self._method("html", args, kwargs)

        async def value(self, *args, **kwargs):
            return await self._method("value", args, kwargs)

        async def attr(self, *args, **kwargs):
            return await self._method("attr", args, kwargs)

        async def count(self, *args, **kwargs):
            return await self._method("count", args, kwargs)

        async def isVisible(self, *args, **kwargs):
            return await self._method("isVisible", args, kwargs)

        async def ariaSnapshot(self, *args, **kwargs):
            return await self._method("ariaSnapshot", args, kwargs)

        async def evaluate(self, *args, **kwargs):
            return await self._method("evaluate", args, kwargs)

        async def waitFor(self, *args, **kwargs):
            return await self._method("waitFor", args, kwargs)

        async def waitForSelector(self, *args, **kwargs):
            return await self._method("waitForSelector", args, kwargs)

        async def screenshot(self, *args, **kwargs):
            return await self._method("screenshot", args, kwargs)

    class _Tab:
        __slots__ = ("_name",)

        def __init__(self, name):
            self._name = _require_name(name, "tab name")

        @property
        def name(self):
            """The host-side tab name used by this handle."""
            return self._name

        def __repr__(self):
            return f"<browser.Tab name={self._name!r}>"

        async def _method(self, method, args, kwargs):
            return await _call(
                self._name,
                [{"method": method, "args": _arguments(args, kwargs)}],
            )

        async def url(self, *args, **kwargs):
            return await self._method("url", args, kwargs)

        async def title(self, *args, **kwargs):
            return await self._method("title", args, kwargs)

        async def goto(self, *args, **kwargs):
            return await self._method("goto", args, kwargs)

        async def back(self, *args, **kwargs):
            return await self._method("back", args, kwargs)

        async def forward(self, *args, **kwargs):
            return await self._method("forward", args, kwargs)

        async def reload(self, *args, **kwargs):
            return await self._method("reload", args, kwargs)

        async def pushState(self, *args, **kwargs):
            return await self._method("pushState", args, kwargs)

        async def frames(self, *args, **kwargs):
            return await self._method("frames", args, kwargs)

        async def dialog(self, *args, **kwargs):
            return await self._method("dialog", args, kwargs)

        async def handleDialog(self, *args, **kwargs):
            return await self._method("handleDialog", args, kwargs)

        async def setDialogs(self, *args, **kwargs):
            return await self._method("setDialogs", args, kwargs)

        async def pageDialogs(self, *args, **kwargs):
            return await self._method("pageDialogs", args, kwargs)

        async def observe(self, *args, **kwargs):
            return await self._method("observe", args, kwargs)

        async def ariaSnapshot(self, *args, **kwargs):
            return await self._method("ariaSnapshot", args, kwargs)

        async def a11y(self, *args, **kwargs):
            return await self._method("a11y", args, kwargs)

        async def webmcpList(self, *args, **kwargs):
            return await self._method("webmcpList", args, kwargs)

        async def webmcpInvoke(self, *args, **kwargs):
            return await self._method("webmcpInvoke", args, kwargs)

        async def webmcpEvents(self, *args, **kwargs):
            return await self._method("webmcpEvents", args, kwargs)

        async def screenshot(self, *args, **kwargs):
            return await self._method("screenshot", args, kwargs)

        async def diffScreenshot(self, *args, **kwargs):
            return await self._method("diffScreenshot", args, kwargs)

        async def pdf(self, *args, **kwargs):
            return await self._method("pdf", args, kwargs)

        async def extract(self, *args, **kwargs):
            return await self._method("extract", args, kwargs)

        async def click(self, *args, **kwargs):
            return await self._method("click", args, kwargs)

        async def dblclick(self, *args, **kwargs):
            return await self._method("dblclick", args, kwargs)

        async def hover(self, *args, **kwargs):
            return await self._method("hover", args, kwargs)

        async def focus(self, *args, **kwargs):
            return await self._method("focus", args, kwargs)

        async def check(self, *args, **kwargs):
            return await self._method("check", args, kwargs)

        async def uncheck(self, *args, **kwargs):
            return await self._method("uncheck", args, kwargs)

        async def keyDown(self, *args, **kwargs):
            return await self._method("keyDown", args, kwargs)

        async def keyUp(self, *args, **kwargs):
            return await self._method("keyUp", args, kwargs)

        async def mouseMove(self, *args, **kwargs):
            return await self._method("mouseMove", args, kwargs)

        async def mouseDown(self, *args, **kwargs):
            return await self._method("mouseDown", args, kwargs)

        async def mouseUp(self, *args, **kwargs):
            return await self._method("mouseUp", args, kwargs)

        async def clickAt(self, *args, **kwargs):
            return await self._method("clickAt", args, kwargs)

        async def wheel(self, *args, **kwargs):
            return await self._method("wheel", args, kwargs)

        async def highlight(self, *args, **kwargs):
            return await self._method("highlight", args, kwargs)

        async def type(self, *args, **kwargs):
            return await self._method("type", args, kwargs)

        async def fill(self, *args, **kwargs):
            return await self._method("fill", args, kwargs)

        async def press(self, *args, **kwargs):
            return await self._method("press", args, kwargs)

        async def scroll(self, *args, **kwargs):
            return await self._method("scroll", args, kwargs)

        async def drag(self, *args, **kwargs):
            return await self._method("drag", args, kwargs)

        async def scrollIntoView(self, *args, **kwargs):
            return await self._method("scrollIntoView", args, kwargs)

        async def select(self, *args, **kwargs):
            return await self._method("select", args, kwargs)

        async def form(self, *args, **kwargs):
            return await self._method("form", args, kwargs)

        async def uploadFile(self, *args, **kwargs):
            return await self._method("uploadFile", args, kwargs)

        async def waitForUrl(self, *args, **kwargs):
            return await self._method("waitForUrl", args, kwargs)

        async def evaluate(self, *args, **kwargs):
            return await self._method("evaluate", args, kwargs)

        async def waitFor(self, *args, **kwargs):
            return await self._method("waitFor", args, kwargs)

        async def waitForSelector(self, *args, **kwargs):
            return await self._method("waitForSelector", args, kwargs)

        async def text(self, *args, **kwargs):
            return await self._method("text", args, kwargs)

        async def html(self, *args, **kwargs):
            return await self._method("html", args, kwargs)

        async def value(self, *args, **kwargs):
            return await self._method("value", args, kwargs)

        async def attr(self, *args, **kwargs):
            return await self._method("attr", args, kwargs)

        async def count(self, *args, **kwargs):
            return await self._method("count", args, kwargs)

        async def box(self, *args, **kwargs):
            return await self._method("box", args, kwargs)

        async def styles(self, *args, **kwargs):
            return await self._method("styles", args, kwargs)

        async def isVisible(self, *args, **kwargs):
            return await self._method("isVisible", args, kwargs)

        async def isEnabled(self, *args, **kwargs):
            return await self._method("isEnabled", args, kwargs)

        async def isChecked(self, *args, **kwargs):
            return await self._method("isChecked", args, kwargs)

        async def waitForText(self, *args, **kwargs):
            return await self._method("waitForText", args, kwargs)

        async def emulate(self, *args, **kwargs):
            return await self._method("emulate", args, kwargs)

        async def devices(self, *args, **kwargs):
            return await self._method("devices", args, kwargs)

        async def clipboardRead(self, *args, **kwargs):
            return await self._method("clipboardRead", args, kwargs)

        async def clipboardWrite(self, *args, **kwargs):
            return await self._method("clipboardWrite", args, kwargs)

        async def clipboardCopy(self, *args, **kwargs):
            return await self._method("clipboardCopy", args, kwargs)

        async def clipboardPaste(self, *args, **kwargs):
            return await self._method("clipboardPaste", args, kwargs)

        async def cookies(self, *args, **kwargs):
            return await self._method("cookies", args, kwargs)

        async def setCookies(self, *args, **kwargs):
            return await self._method("setCookies", args, kwargs)

        async def clearCookies(self, *args, **kwargs):
            return await self._method("clearCookies", args, kwargs)

        async def storage(self, *args, **kwargs):
            return await self._method("storage", args, kwargs)

        async def setStorage(self, *args, **kwargs):
            return await self._method("setStorage", args, kwargs)

        async def clearStorage(self, *args, **kwargs):
            return await self._method("clearStorage", args, kwargs)

        async def saveState(self, *args, **kwargs):
            return await self._method("saveState", args, kwargs)

        async def loadState(self, *args, **kwargs):
            return await self._method("loadState", args, kwargs)

        async def addInitScript(self, *args, **kwargs):
            return await self._method("addInitScript", args, kwargs)

        async def removeInitScript(self, *args, **kwargs):
            return await self._method("removeInitScript", args, kwargs)

        async def initScripts(self, *args, **kwargs):
            return await self._method("initScripts", args, kwargs)

        async def waitForDownload(self, *args, **kwargs):
            return await self._method("waitForDownload", args, kwargs)

        async def downloads(self, *args, **kwargs):
            return await self._method("downloads", args, kwargs)

        async def fetchFile(self, *args, **kwargs):
            return await self._method("fetchFile", args, kwargs)

        async def console(self, *args, **kwargs):
            return await self._method("console", args, kwargs)

        async def errors(self, *args, **kwargs):
            return await self._method("errors", args, kwargs)

        async def clearConsole(self, *args, **kwargs):
            return await self._method("clearConsole", args, kwargs)

        async def traceStart(self, *args, **kwargs):
            return await self._method("traceStart", args, kwargs)

        async def traceStop(self, *args, **kwargs):
            return await self._method("traceStop", args, kwargs)

        async def profileStart(self, *args, **kwargs):
            return await self._method("profileStart", args, kwargs)

        async def profileStop(self, *args, **kwargs):
            return await self._method("profileStop", args, kwargs)

        async def metrics(self, *args, **kwargs):
            return await self._method("metrics", args, kwargs)

        async def route(self, *args, **kwargs):
            return await self._method("route", args, kwargs)

        async def unroute(self, *args, **kwargs):
            return await self._method("unroute", args, kwargs)

        async def routes(self, *args, **kwargs):
            return await self._method("routes", args, kwargs)

        async def requests(self, *args, **kwargs):
            return await self._method("requests", args, kwargs)

        async def request(self, *args, **kwargs):
            return await self._method("request", args, kwargs)

        async def clearRequests(self, *args, **kwargs):
            return await self._method("clearRequests", args, kwargs)

        async def harStart(self, *args, **kwargs):
            return await self._method("harStart", args, kwargs)

        async def harStop(self, *args, **kwargs):
            return await self._method("harStop", args, kwargs)

        async def allowedDomains(self, *args, **kwargs):
            return await self._method("allowedDomains", args, kwargs)

        async def vitals(self, *args, **kwargs):
            return await self._method("vitals", args, kwargs)

        async def reactEnable(self, *args, **kwargs):
            return await self._method("reactEnable", args, kwargs)

        async def reactTree(self, *args, **kwargs):
            return await self._method("reactTree", args, kwargs)

        async def reactInspect(self, *args, **kwargs):
            return await self._method("reactInspect", args, kwargs)

        async def reactRenders(self, *args, **kwargs):
            return await self._method("reactRenders", args, kwargs)

        async def reactSuspense(self, *args, **kwargs):
            return await self._method("reactSuspense", args, kwargs)

        async def recordStart(self, *args, **kwargs):
            return await self._method("recordStart", args, kwargs)

        async def recordStop(self, *args, **kwargs):
            return await self._method("recordStop", args, kwargs)

        async def recordRestart(self, *args, **kwargs):
            return await self._method("recordRestart", args, kwargs)

        async def recording(self, *args, **kwargs):
            return await self._method("recording", args, kwargs)

        def id(self, element_id):
            """Return a synchronous handle for a numeric observed element id."""
            if isinstance(element_id, bool) or not isinstance(element_id, int):
                raise TypeError("tab.id() expects an integer element id")
            return _Element(self._name, "id", element_id)

        def ref(self, ref_id):
            """Return a synchronous handle for an ARIA reference id."""
            if not isinstance(ref_id, str) or not ref_id:
                raise TypeError("tab.ref() expects a non-empty reference id")
            return _Element(self._name, "ref", ref_id)

        def frame(self, selector_or_name_or_url):
            """Return a synchronous proxy for a child frame."""
            if not isinstance(selector_or_name_or_url, str) or not selector_or_name_or_url:
                raise TypeError("tab.frame() expects a non-empty selector, name, or URL")
            return _Frame(self._name, selector_or_name_or_url)

        async def act(self, intent, *, fill=None, select=None, threshold=None, dryRun=None):
            """Pick the element `intent` describes with the judge, then click, fill or select it."""
            if not isinstance(intent, str) or not intent.strip():
                raise TypeError("tab.act() expects a non-empty intent string")
            details = await _invoke(
                "act",
                {
                    "name": self._name,
                    "intent": intent,
                    "fill": fill,
                    "select": select,
                    "threshold": threshold,
                    "dry_run": dryRun,
                },
            )
            return details.get("value")

        async def expect(self, condition, *, threshold=None):
            """Judge whether the page shows `condition`; returns True or False."""
            if not isinstance(condition, str) or not condition.strip():
                raise TypeError("tab.expect() expects a non-empty condition string")
            details = await _invoke(
                "expect",
                {"name": self._name, "condition": condition, "threshold": threshold},
            )
            return details.get("value")

        async def run(self, code, *, timeout=None):
            """Run a JavaScript code string in this tab and return its value."""
            if not isinstance(code, str) or not code.strip():
                raise TypeError("tab.run() expects a JavaScript code string")
            details = await _invoke(
                "run",
                {"name": self._name, "code": code, "timeout": timeout},
            )
            return details.get("value")

        async def close(self, *, kill=None, timeout=None):
            """Close this tab handle's host-side tab."""
            await _invoke(
                "close",
                {"name": self._name, "kill": kill, "timeout": timeout},
            )

    _remote_debugging = re.compile(r"远程调试|remote debugging", re.IGNORECASE)
    _allow_button = re.compile(r"允许|allow", re.IGNORECASE)

    def _native_app(win, apps):
        for app in apps:
            if app.get("pid") != win.get("pid"):
                continue
            exe = re.split(r"[\\/]", app.get("path", ""))[-1].lower()
            if exe.endswith(".exe"):
                return {"msedge.exe": "edge-native", "chrome.exe": "chrome-native"}.get(exe)
        return {"Microsoft Edge": "edge-native", "Google Chrome": "chrome-native"}.get(win.get("app"))

    def _require_manual(url, reason):
        return f"{reason} 也可手动打开 {url}，开启远程调试，并在浏览器的授权提示中点击“允许”。"

    async def _wait_for_native_control(read):
        deadline = time.monotonic() + 4
        while True:
            result = await read()
            if result:
                return result
            if time.monotonic() >= deadline:
                return None
            await asyncio.sleep(0.1)

    async def _open_native_settings(desktop, windows, apps, kind, url):
        candidates = [win for win in windows if win.get("title") and
                      not _remote_debugging.search(win["title"]) and _native_app(win, apps) == kind]
        if not candidates:
            raise RuntimeError("请先打开默认浏览器，并让浏览器窗口保持可见（不要最小化）。")
        main = next((win for win in candidates if win.get("focused")), candidates[0])
        win = await desktop.window(main["id"])

        async def on_settings_page():
            for entry in await win.find(role="edit"):
                if re.search(r"地址和搜索栏|地址栏|address and search bar|address bar", entry.title or "", re.I):
                    value = await entry.value()
                    return value in (url, re.sub(r"^\w+://", "", url))
            return False

        async def read_checkbox():
            if not await on_settings_page():
                return None
            controls = [el for el in await win.find(role="checkbox") if
                        _remote_debugging.search(f"{el.title or ''} {el.description or ''}")]
            if len(controls) != 1:
                return None
            attributes = await controls[0].attributes()
            state = re.search(r"(?:^|\(|;)\s*checked=(true|false)(?=;|\)|$)", attributes.get("AriaProperties", ""), re.I)
            return controls[0], state[1].lower() if state else None

        async def checked():
            checkbox = await read_checkbox()
            return checkbox is not None and checkbox[1] == "true"

        try:
            await win.press("ctrl+t")
            await win.type(url)
            await win.press("enter")
            checkbox = await _wait_for_native_control(read_checkbox)
            if checkbox and checkbox[1] == "true":
                raise RuntimeError("远程调试已勾选，但浏览器连接仍不可用。")
            if not checkbox or checkbox[1] != "false":
                raise RuntimeError("无法核对设置页地址和远程调试开关的状态，未更改开关。")
            await checkbox[0].click()
            if not await _wait_for_native_control(checked):
                raise RuntimeError("未能确认远程调试开关已打开。")
            if not await on_settings_page():
                raise RuntimeError("活动标签页已切换，未关闭设置页。")
            await win.press("ctrl+w")
        except Exception as error:
            raise RuntimeError(_require_manual(url, str(error))) from error

    async def _approve_native(desktop, dialog, prior_focus, browser_windows, attempt):
        window_id = dialog["id"]
        win = await desktop.window(window_id)

        def is_allow(button):
            return _allow_button.fullmatch((button.title or button.description or "").strip()) is not None

        async def buttons():
            return await win.find(role="button")

        async def popup_open():
            return any(window["id"] == window_id for window in await desktop.windows())

        async def focus_after_close():
            if await popup_open():
                return None
            current = await desktop.focusedWindow()
            if current is None:
                return None
            if prior_focus and current.id == prior_focus["id"] and current.pid == prior_focus.get("pid"):
                return current
            if any(window["id"] == current.id and window.get("pid") == current.pid for window in browser_windows):
                return current
            return None

        async def restore_after_close():
            current = await focus_after_close()
            if not prior_focus or not current or current.id == prior_focus["id"]:
                return
            response = await _omp_prelude("computer", {
                "action": "call",
                "chain": [
                    {"method": "window", "args": [prior_focus["id"]]},
                    {"method": "restoreFocus", "args": [current.id, current.pid, prior_focus.get("pid")]},
                ],
            })
            if response.get("hasError"):
                raise RuntimeError(response.get("details", {}).get("error", {}).get("message", response.get("text")))
            if response.get("text"):
                print(response["text"])

        async def confirm(send):
            try:
                await send()
            except Exception as error:
                # Closing the foreground popup returns focus to its owner. Don't resend input;
                # only accept the report if the modal is gone and the original window or its browser is in front.
                if (not str(error).startswith("InputFailed:") or
                    "foreground changed during takeover" not in str(error) or not await focus_after_close()):
                    raise

        async def ready():
            return attempt.done() or sum(is_allow(button) for button in await buttons()) == 1

        if not await _wait_for_native_control(ready):
            raise RuntimeError("未能找到授权弹窗的‘允许’按钮。")
        for step in range(4):
            if attempt.done():
                return
            controls = await buttons()
            allowed = [button for button in controls if is_allow(button)]
            if len(allowed) != 1:
                break
            if allowed[0].focused:
                if attempt.done():
                    return
                await confirm(lambda: win.press("enter"))
                await asyncio.sleep(0.2)
                if not attempt.done() and await popup_open():
                    allowed = [button for button in await buttons() if is_allow(button)]
                    if len(allowed) == 1 and allowed[0].focused and not attempt.done():
                        await confirm(allowed[0].click)
                        await asyncio.sleep(0.2)
                await restore_after_close()
                return
            if step < 3 and not attempt.done():
                await win.press("tab")
        if not attempt.done():
            raise RuntimeError("无法核对授权弹窗的焦点是否在‘允许’按钮，未确认授权。")

    class _Browser:
        __slots__ = ()

        def __repr__(self):
            return "<browser>"

        async def connectNative(self, *, url=None, name=None, timeout=None):
            """Connect to the Windows default Edge/Chrome, then open a tab."""
            if sys.platform != "win32":
                raise RuntimeError("browser.connectNative() 仅支持 Windows。")
            if (url is not None and not isinstance(url, str) or
                name is not None and (not isinstance(name, str) or not name) or
                timeout is not None and (isinstance(timeout, bool) or
                    not isinstance(timeout, (int, float)) or not math.isfinite(timeout))):
                raise TypeError("browser.connectNative() accepts only url, name, and a numeric timeout.")
            details = await _invoke("resolveNative", {"timeout": timeout}, quiet=True)
            resolved = details["value"]
            timeout = details["nativeTimeout"]
            kind, endpoint_live, inspect_url = (resolved[key] for key in ("kind", "endpointLive", "inspectUrl"))
            desktop = globals().get("computer")
            manual = _require_manual(inspect_url, "当前会话没有启用 computer，且无可复用的浏览器连接。请先运行 /computer 再重试。")
            if desktop is None:
                if not endpoint_live:
                    raise RuntimeError(manual)
                try:
                    await _invoke("targets", {"app": kind, "timeout": 3, "reuseNative": True}, quiet=True)
                except Exception as error:
                    raise RuntimeError(f"{manual} 短时连接等待已停止；若其他会话仍在等待，请在浏览器手动确认。") from error
            else:
                windows = await desktop.windows()
                prior_focus = next((win for win in windows if win.get("focused")), None)
                apps = await desktop.apps.list(runningOnly=True)
                old_dialogs = {win["id"] for win in windows if _remote_debugging.search(win["title"])}
                if not endpoint_live:
                    await _open_native_settings(desktop, windows, apps, kind, inspect_url)

                    async def endpoint_ready():
                        current = await _invoke("resolveNative", {"app": kind, "timeout": timeout}, quiet=True)
                        return current["value"]["endpointLive"]

                    if not await _wait_for_native_control(endpoint_ready):
                        raise RuntimeError(_require_manual(inspect_url, "开关已开，但浏览器调试连接仍不可用。"))
                attempt_id = str(uuid.uuid4())
                attempt = asyncio.create_task(_invoke("targets", {
                    "app": kind, "timeout": timeout, "nativeAttempt": attempt_id,
                }, quiet=True))
                try:
                    while not attempt.done():
                        dialogs = [win for win in await desktop.windows() if win["id"] not in old_dialogs and
                                   _remote_debugging.search(win["title"]) and _native_app(win, apps) == kind]
                        if attempt.done():
                            break
                        if len(dialogs) > 1:
                            raise RuntimeError("找到多个新授权弹窗，无法确认哪一个属于本次调用，未点击。")
                        if dialogs:
                            dialog = dialogs[0]
                            owners = [win for win in windows if win.get("pid") == dialog.get("pid") and
                                      win["id"] not in old_dialogs and _native_app(win, apps) == kind]
                            await _approve_native(desktop, dialog, prior_focus, owners, attempt)
                            break
                        await asyncio.wait([attempt], timeout=0.1)
                    await attempt
                except Exception as error:
                    if not attempt.done():
                        await _invoke("cancelNative", {"nativeAttempt": attempt_id}, quiet=True)
                    await asyncio.gather(attempt, return_exceptions=True)
                    prefix = "" if endpoint_live else "开关已开，但"
                    raise RuntimeError(_require_manual(inspect_url, f"{prefix}连接未完成：{error}")) from error
            opened = await _invoke("open", {"app": kind, "reuseNative": True, "url": url, "name": name})
            return _Tab(_require_name(opened.get("name"), "browser.connectNative()"))

        async def open(
            self,
            *,
            name=None,
            url=None,
            app=None,
            argv=None,
            target=None,
            viewport=None,
            wait_until=None,
            dialogs=None,
            allowed_domains=None,
            init_scripts=None,
            downloads=None,
            user_agent=None,
            insecure=None,
            headed=None,
            timeout=None,
            persist=None,
        ):
            """Open or attach to a browser tab and return its handle."""
            if name is not None:
                _require_name(name, "browser.open()")
            details = await _invoke(
                "open",
                {
                    "name": name,
                    "url": url,
                    "app": app,
                    "argv": argv,
                    "target": target,
                    "viewport": viewport,
                    "wait_until": wait_until,
                    "dialogs": dialogs,
                    "allowed_domains": allowed_domains,
                    "init_scripts": init_scripts,
                    "downloads": downloads,
                    "user_agent": user_agent,
                    "insecure": insecure,
                    "headed": headed,
                    "timeout": timeout,
                    "persist": persist,
                },
            )
            opened_name = details.get("name")
            if not isinstance(opened_name, str) or not opened_name:
                raise RuntimeError("browser.open() returned an invalid tab name")
            return _Tab(opened_name)

        def tab(self, name="main"):
            """Re-acquire a synchronous handle for an existing named tab."""
            return _Tab(_require_name(name, "browser.tab()"))

        async def tabs(self):
            """List managed browser tabs."""
            details = await _invoke("tabs", {}, quiet=True)
            value = details.get("value")
            return value if isinstance(value, list) else []

        async def targets(self, *, app=None, timeout=None):
            """List the user's own pages `target` can adopt (Tern browser blocks or relay Chrome tabs)."""
            details = await _invoke("targets", {"app": app, "timeout": timeout}, quiet=True)
            value = details.get("value")
            return value if isinstance(value, list) else []

        async def chromeDialogs(self):
            """List the browser's native popups over omp's tabs (macOS): id, tab, kind, title, text, buttons, size."""
            details = await _invoke("chromeDialogs", {}, quiet=True)
            value = details.get("value")
            return value if isinstance(value, list) else []

        async def answerChromeDialog(self, id, button):
            """Press `button` (case-insensitive; "Escape" dismisses) in popup `id`, an id chromeDialogs() listed."""
            if not isinstance(id, (str, int)) or isinstance(id, bool) or str(id) == "":
                raise TypeError("browser.answerChromeDialog() expects the popup id browser.chromeDialogs() listed")
            if not isinstance(button, str) or not button.strip():
                raise TypeError('browser.answerChromeDialog() expects a button name, such as "Allow" or "Escape"')
            details = await _invoke(
                "answerChromeDialog", {"dialog": str(id), "button": button}, quiet=True
            )
            return details.get("value")

        async def allowDownloads(self, origin):
            """Let `origin` start several downloads in the user's Chrome without its prompt (relay only)."""
            if not isinstance(origin, str) or not origin:
                raise TypeError('browser.allowDownloads() expects a site, such as "https://bank.example"')
            details = await _invoke("allowDownloads", {"origin": origin})
            value = details.get("value")
            return value if isinstance(value, list) else []

        async def close(self, *, name=None, all=None, kill=None, timeout=None):
            """Close one or all managed browser tabs."""
            if name is not None:
                _require_name(name, "browser.close()")
            await _invoke(
                "close",
                {"name": name, "all": all, "kill": kill, "timeout": timeout},
            )

    return _Browser()


browser = _make_browser()
del _make_browser
