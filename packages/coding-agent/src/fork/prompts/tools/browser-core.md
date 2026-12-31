Drive browser tabs from JavaScript or Python Eval. Options, browser modes and limits: `help://eval/browser`.

<instruction>
- Static content? Use `read`. Use `browser` for JavaScript execution, authenticated sessions, and interactive actions.
- `await browser.open({name?, url?, app?, target?, timeout?, persist?})` returns a `BrowserTab`;
  `browser.tab(name)` returns an open one; `await browser.tabs()` lists them;
  `await browser.targets({app?})` lists pages `target` can adopt;
  `await browser.close({name?, all?})` releases tabs. Python takes the same names as keyword arguments.
- Relay tabs omp opened close when the session ends. For a page you leave open for the user, pass `persist: true` to `open`;
  for a tab already open, call `browser.open({ name, persist: true })` again with its name.
- `open`, `close`, and `run` take `timeout` in seconds; `waitFor*` helpers take it in milliseconds.
- Tab helpers:
  - Navigation: `url`, `title`, `goto`, `back`, `forward`, `reload`.
  - Look: `observe({selector?, filter?, viewportOnly?, includeAll?})` → `.elements` with ids. Match by role, name and context, NEVER by position alone.
    `text(selector?)`, `extract("markdown"|"text"?, {selector?, outline?, filter?})`, `value`, `attr`, `count`, `isVisible`,
    `form(selector?)` (a form's fields with labels and current values, hidden inputs, submit buttons; no raw HTML),
    `screenshot({selector?, fullPage?})`. `text()` without a selector reads `<body>`.
    By default, `extract()` returns the main article if it contains most of the page's text, otherwise the whole visible page.
  - Act: `click(selector, {button?, count?, waitUnobscured?})` (`waitUnobscured: ms` waits for an overlay to clear), `dblclick`, `hover`, `check`, `uncheck`,
    `fill(selector, text)`, `type(selector, text)`, `press(key, {selector?})`,
    `select(selector, …values)` (for `<select>`; `fill` does not handle them; returns the chosen `{value, label, index}`), `uploadFile(selector, …paths)`,
    `scroll(dx, dy)`, `drag(from, to)`, `clickAt(x, y)`.
  - Wait for the expected change with `waitForSelector`, `waitForUrl` or `waitForText`, NEVER a fixed sleep. Verify the result before retrying an action.
  - Frames: `frame(selectorOrNameOrUrl)` (any part of the URL, or a `*` glob) returns a handle with `click`, `fill`, `type`, `press`, `text`, `evaluate`, `waitForSelector`.
  - Dialogs: alerts are accepted automatically; confirms and prompts wait for `handleDialog`.
  - Downloads: start `waitForDownload()` and the click that downloads in one `tab.run`.
  - Page JavaScript: `tab.evaluate(fnOrExpression)` runs in the page; a string is an expression (no top-level `return`), so pass a function to use `return`.
{% if act %}
- Tedious navigation through several known steps (a chain of links, menus, filters): loop `await tab.act(intent)` over them in one cell (the judge picks and clicks the element `intent` describes; throws with candidates when unsure), and check with `await tab.expect(condition)`, instead of an observe per step.
{% endif %}
- `tab.id(n)` (an id from the last `observe()`) and `tab.ref("e5")` (a ref from the last `ariaSnapshot()`)
  return element handles with `click`, `fill`, `type`, `press`, `select`, `check`, `text`, `value`, `evaluate` and more.
- `await tab.run(fnOrCode, {args?, timeout?})` runs a function, called with `{tab, page, browser}` and then each `args` item,
  in a separate runtime with Puppeteer `page`; it is Node, not the page.
  Python `await tab.run(code, timeout=…)` takes a JavaScript code string only.
- Selectors: CSS plus `aria/…`, `text/…`, `xpath/…`, `pierce/…`, `label/…`, `placeholder/…`, `role/<role>[name="…"]`. No Playwright selectors.
- Group known steps in one cell. Navigation and re-renders invalidate ids and refs: re-observe before reusing them.
- Filter large results in Eval; print only what answers the question.
</instruction>

<examples>
```javascript
// Already open; controls identified from observe().
const tab = browser.tab("orders");
await tab.fill("label/Order number", "A123");
await tab.click('role/button[name="Search" exact]');
await tab.waitForText("Order A123");
print(await tab.text("#results"));
```
</examples>

<critical>
- MUST open a tab before direct use; `browser.tab(name)` does not open one.
- Default to `tab.observe()`; use screenshots for visual confirmation.
- `tab.run` has full Bun/Node and tool-bridge access; it is not sandboxed.
</critical>
