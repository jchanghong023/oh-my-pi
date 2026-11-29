---
name: tui-test
description: "Control, inspect, test, and record real terminal apps with the tui-test CLI or its Rust, Python, and JavaScript APIs. Use for shells, TUI apps, text and style locators, keyboard or mouse input, terminal state, clipboard waits, screenshots, recordings, snapshots, and live terminal sessions."
---

# tui-test

Use `tui-test` to control and test a real terminal.

## Pick an API

| Context | Use | Reference |
| --- | --- | --- |
| Agent or shell workflow | CLI | [CLI](#cli) |
| Python code | `tui_test` | [Python](#python) |
| JavaScript or TypeScript | `@microsoft/tui-test` | [JavaScript](#javascript) |
| Rust code | `tui-test-rs` | [Rust](#rust) |
| Common tasks | Current project language | [Recipes](#recipes) |

Use the library that matches the project. Use the CLI when the terminal must persist across separate commands or be watched with `monitor`.

CLI and library sessions do not share state.

## CLI

```sh
tui-test run my-app
tui-test expect text "Ready"
tui-test click text "Continue"
tui-test expect text "Done"
tui-test close
```

Run `tui-test agent-context` for exact command and option names.

## Python

```python
from tui_test import TuiTest

async with TuiTest.ephemeral() as terminal:
    await terminal.run("my-app")
    await terminal.get_by_text("Ready").expect()
    await terminal.get_by_text("Continue").click()
```

## JavaScript

```js
import { TuiTest } from "@microsoft/tui-test";

const terminal = TuiTest.ephemeral();
try {
  await terminal.run("my-app");
  await terminal.getByText("Ready").expect();
  await terminal.getByText("Continue").click();
} finally {
  await terminal.closeQuiet();
}
```

## Locators

Use text and style locators for visible terminal state.

```python
save = (
    terminal
    .get_by_text("Settings")
    .get_by_text("Save", direction="after")
    .unique()
)

await save.click()
```

- Use `first()`, `last()`, `nth()`, or `unique()` before an action when text repeats.
- Use `get_by_style()` or `getByStyle()` for colors and attributes.
- Use `direction="within"`, `"after"`, or `"before"` for relative matches.
- Use `locations()` or `count()` for immediate reads.
- Use `wait()`, `expect()`, or `click()` when the app may still be changing.

## Wait for state

| Need | Use |
| --- | --- |
| Visible or hidden text | Locator `wait()` or `expect()` |
| Submitted command finished | `wait command`, `wait_command()`, `waitCommand()` |
| Program exited | `wait exit`, `wait_exit()`, `waitExit()` |
| Shell prompt ready | `wait ready`, `wait_ready()`, `waitReady()` |
| Screen stopped changing | `wait idle`, `wait_idle()`, `waitIdle()` |
| Clipboard changed or matched | `wait clipboard`, `wait_clipboard()`, `waitClipboard()` |
| Bell fired | `wait bell`, `wait_bell()`, `waitBell()` |

Do not use a fixed sleep when a wait can describe the state.

## Keep tests stable

- Give parallel tests unique sessions.
- Use `open` for shell commands and `run` for an app.
- Assert the exit code separately from visible text.
- Keep the shell, terminal size, cwd, environment, and timeouts explicit when they affect output.
- Use semantic mouse buttons: `left`, `middle`, or `right`.
- Close every session. Prefer the Python and JavaScript test helpers.

## Capture output

Use `screenshot` for text, SVG, or PNG. SVG, PNG, APNG, and GIF support `--background COLOR` and `--transparent`. MP4 supports `--background` only. Use `record` for APNG, GIF, MP4, or asciinema. Configure `[trace]` with `mode = "on-failure"` and a `directory` for test artifacts, including agent-readable Markdown/JSON, an asciicast, and standalone HTML. Trace modes are `off` (default), `on`, and `on-failure`; `[recording]` only accepts `directory`.

For a failed assertion that must be understood offline, add `--failure-artifacts <dir>`. Agents should read `failure.md` first, then `failure.json` for exact locator/process evidence and `timeline.json` for retained per-cell frame metadata. Users can open `failure.html` directly from disk to navigate assertion checkpoints, step frames, and inspect clicked cells. Missing history is explicit; sampled frames are not a complete recording. Add `--failure-artifact-recording` for a continuous cast only when terminal output is safe to retain; diagnostic bundles can contain sensitive terminal text, titles, and locator operands.

## References

- [CLI](#cli)
- [Python](#python)
- [JavaScript](#javascript)
- [Rust](#rust)
- [Recipes](#recipes)

---

# CLI

Use the CLI for terminal work split across separate commands.

[Back to the skill](#tui-test)

## Start

| Command | Use |
| --- | --- |
| `open [options]` | Open a shell. |
| `run [options] PROGRAM [ARGS...]` | Run an app. |
| `[global options] -- PROGRAM [ARGS...]` | Alias for `run`. |
| `restart [--graceful-timeout MS]` | Restart the session. |
| `sessions` | List sessions. |
| `close [--all]` | Close sessions. |

Use `--session NAME` to select a session. `open` and `run` reuse it unless `--restart` is set.

`open` and `run` accept `--screen-history-limit COUNT` to control how many distinct recent screens are retained for failures.

`restart` replays the last successful spawn, preserving its original working directory, options, and latest terminal size. It sends Ctrl-C and waits up to 5000 ms before forcing replacement; `--graceful-timeout 0` skips the wait. It works after child exit, but not after `close` or daemon shutdown. The terminal and automatic recording start fresh.

## Locate text

```sh
tui-test find text "Save"
tui-test expect text "Save" --fg green
tui-test click text "Save" --after-text "Settings"
tui-test highlight text 'item \d+' --regex
```

Common options:

| Option | Use |
| --- | --- |
| `--regex` | Match a regular expression. |
| `--full` | Include scrollback. |
| `--whitespace exact\|normalize` | Match whitespace. |
| `--after-text TEXT` | Search after an anchor. |
| `--before-text TEXT` | Search before an anchor. |
| `--match any\|unique\|first\|last` | Select matches. |
| `--nth N` | Select a zero-based match. |

Style options: `--fg`, `--bg`, `--bold`, `--dim`, `--italic`, `--underline-style`, `--underline-color`, `--inverse`, `--hidden`, `--strikethrough`, and `--blink`.

`--link URL` matches that hyperlink on every cell, including spaces.
Use `--link ""` for unlinked cells. Other style filters ignore spaces.

`--link` is a separate whole-match constraint, not a style field. Native
Rust/JavaScript/Python locators also support cell-set AND/OR and locator-based
containment filters; the CLI does not expose a shell expression syntax for
those operations. Locator protocol requests carry expression queries rather
than native binding stage arrays.

`click text` also accepts `--button left|middle|right`, `--alt`, `--ctrl`, `--shift`, `--clicks`, and `--timeout`.

## Send input

| Command | Use |
| --- | --- |
| `submit [TEXT]` | Type and press Enter. |
| `type TEXT` | Type text. |
| `write DATA` | Write raw bytes. |
| `key press KEYS...` | Press keys. |
| `key down\|repeat\|up KEYS...` | Send key events. |
| `mouse click [X Y] [options]` | Click a cell or `--on-text`. |
| `mouse move X Y` | Move the pointer. |
| `mouse down\|up X Y [options]` | Press or release a button. |
| `mouse drag X1 Y1 X2 Y2 [options]` | Drag. |
| `mouse scroll up\|down [--amount N]` | Scroll. |
| `resize COLS ROWS` | Resize. |
| `signal NAME` | Send a signal. |

Mouse button options are `--button left|middle|right`, `--alt`, `--ctrl`, and `--shift`.

## Wait

| Command | Use |
| --- | --- |
| `wait command` | Wait for `submit`. |
| `wait exit` | Wait for `run`. |
| `wait ready` | Wait for a prompt. |
| `wait idle` | Wait for the screen to settle. |
| `wait title TEXT` | Wait for a title. |
| `wait clipboard [TEXT]` | Wait for a clipboard change or match. |
| `wait bell` | Wait for a bell. |

Most waits accept `--timeout MS`. `expect`, `click`, and `highlight` retry. `find` reads the current screen.

## Inspect

| Command | Use |
| --- | --- |
| `state` | Read session state, modes, colors, and text. |
| `text [--full]` | Read terminal text. |
| `cells X Y [W H]` | Read cells and styles. |
| `get FIELD` | Read one field. |
| `screenshot [PATH] [--background COLOR \| --transparent]` | Read text or save SVG or PNG. |

Fields: `command`, `output`, `exit-code`, `cwd`, `cursor`, `modes`, `colors`,
`size`, `title`, `clipboard`, `bells`, and `bell-events`.

## Assert

| Command | Use |
| --- | --- |
| `expect text TEXT` | Assert a locator. |
| `expect title TEXT` | Assert a title. |
| `expect output TEXT` | Assert command output. |
| `expect exit-code CODE` | Assert the last exit code. |
| `expect bell COUNT` | Wait until the cumulative bell count reaches `COUNT`. |
| `expect snapshot NAME [-u] [--include-style] [--include-title]` | Assert a snapshot. |

## Capture

| Command | Use |
| --- | --- |
| `record start PATH [--background COLOR \| --transparent]` | Start a recording. |
| `record stop` | Finish it. |
| `get-recording [SESSION]` | Read the automatic asciinema recording. |
| `monitor` | Watch a session live. |
| `monitor --interactive` | Forward keyboard, paste, and supported SGR mouse input; Ctrl+] detaches. |

Interactive monitors mirror the session's keyboard, paste, and mouse modes.

## Failure diagnostics

Configure `[trace]` before `open` or `run`. Use `mode = "on"` to retain every session or `"on-failure"` to retain failures. Users can open `trace.html` or replay `session.cast`; agents should read `trace.md`, `trace.json`, and `timeline.json`.

To write artifacts for one assertion:

```sh
tui-test --json \
  --failure-artifacts ./artifacts/failures \
  --diagnostic-context test=settings-save \
  expect text "Save" --fg green --timeout 5000
```

Artifact modes:

| Mode | Files |
| --- | --- |
| `none` | No per-failure files. |
| `text` | `failure.json`, `current.txt`, and `failure.md`. |
| `html` | A standalone `failure.html` with its diagnostic data and evidence embedded. |
| `all` | The text and HTML outputs plus `current.svg` and `timeline.json`. |

`--failure-artifact-recording` adds `session.cast`. Review artifacts before sharing because they can contain terminal output and other user data.

## Configure

```toml
[profiles.default]
scrollback = 10000

[recording]
directory = "./casts"

[trace]
mode = "on-failure"
directory = "./traces"

[diagnostics]
screen-history-limit = 10
```

Trace modes: `off`, `on-failure`, and `on`. The default is `off`.
`recording.directory` is optional and independent of `trace.directory`.
The old `recording.mode` field is rejected. Relative directories in a config
file resolve beside that file.

## Terminal modes

`get modes` and `state.modes` report boolean modes; all keys are present.
`state.mouse_mode` is `none`, `click`, `drag`, or `motion`.
Use `expect mode NAME [--off]` to check a mode.

```sh
tui-test get cursor --json          # x, y, visible, shape, color
tui-test expect cursor --hidden
tui-test expect cursor --visible --shape bar
tui-test expect cursor --x 4 --y 0
tui-test expect mode alternate_screen
tui-test expect mode bracketed_paste --off
```

`expect cursor` checks only the properties you name. Cursor visibility and
wrapping are on by default. For portable alternate-screen tests, use
`CSI ?1049 h` to enter and `CSI ?1049 l` to exit.

## Terminal colors

`get colors` and `state.colors` report `foreground`, `background`, `cursor`,
and `palette` entries that differ from the profile. Unchanged defaults use
the session profile.

```sh
tui-test get colors --json                       # foreground, background, cursor, palette
tui-test expect colors --background '#1d1f21'
tui-test expect colors --foreground 7 --cursor '#ff0000'
tui-test expect colors --palette '1=#00ff00' --palette '200=#123456'
```

Colors accept hex RGB, `r,g,b`, or an ANSI index from the session's palette.
`default` is not accepted. `expect colors` checks the named slots together;
repeat `--palette` to check multiple entries.

## Agent commands

| Command | Use |
| --- | --- |
| `usage` | Short guide. |
| `agent-context` | Exact command schema as JSON. |
| `skill` | Complete agent guide. |
| `skill --add` | Install this skill. |

---

# Python

Use `tui_test` from Python code and tests.

[Back to the skill](#tui-test)

## Start

```sh
pip install tui-test
```

```python
from tui_test import TuiTest

async with TuiTest.ephemeral() as terminal:
    await terminal.run("my-app")
    await terminal.get_by_text("Ready").expect()
    await terminal.get_by_text("Continue").click()
```

## Locators

```python
locator = (
    terminal
    .get_by_text("Settings")
    .get_by_text("Save", direction="after")
    .unique()
)
```

| Method | Use |
| --- | --- |
| `get_by_text(text, **options)` | Match text or regex. |
| `get_by_style(style, **options)` | Match appearance; when chained, require it on the whole match. |
| `get_by_link(uri, **options)` | Match an OSC 8 target; when chained, require it on every cell. `""` means unlinked. |
| `and_(other)`, `or_(other)` | Intersect/union cells, then form contiguous per-row runs. |
| `filter(has=..., has_not=...)` | Keep whole matches containing an inner match or containing none. |
| `any()` | Keep all matches. |
| `unique()` | Require one match. |
| `first()`, `last()`, `nth(index)` | Select a match. |
| `locations()`, `location()`, `count()`, `all()` | Read matches. |
| `wait(state="visible", timeout=None)` | Wait for visible or hidden. |
| `expect(not_=False, timeout=None)` | Assert. |
| `click(**options)` | Click. |
| `highlight(timeout=None)` | Highlight. |

Text options: `regex`, `full`, `whitespace`, and chained `direction`.

Style/link options are `full` and chained `direction`. Filter accepts locators
only; use `get_by_text()` for text containment. A partially linked text match
passes `filter(has=terminal.get_by_link(uri))` but fails chained
`get_by_link(uri)`. `and_(terminal.get_by_link(uri))` returns its linked cells.
Appearance refinement skips blanks when visible characters are present;
link refinement checks blanks too.

Composition requires operands from the same terminal instance. It is lazy,
uses one snapshot, and merges adjacent selected cells even from different
matches. Separate rows remain separate runs; composed text uses exact-grid
whitespace. Any `full` branch makes the whole query use the full grid.

Click options: `button`, `alt`, `ctrl`, `shift`, `clicks`, and `timeout`.

## Session

| Method | Use |
| --- | --- |
| `open(**options)` | Open a shell. |
| `run(program, *args, **options)` | Run an app. |
| `restart(graceful_timeout=5000)` | Restart the session. |
| `submit(text=None)` | Type and press Enter. |
| `type(text)`, `write(data)` | Send text or bytes. |
| `resize(cols, rows)` | Resize. |
| `signal(name)`, `kill()` | Stop the child. |
| `state()`, `text()`, `cells()` | Read terminal state. |
| `get_command()`, `get_output()`, `get_exit_code()` | Read command state. |
| `get_cwd()`, `get_cursor()`, `get_size()`, `get_title()` | Read terminal fields. |
| `get_clipboard()` | Read the session clipboard. |
| `get_bell_count()`, `get_bell_events()` | Read bells. |
| `wait_command()`, `wait_exit()`, `wait_ready()`, `wait_idle()` | Wait for state. |
| `wait_title()`, `wait_clipboard()`, `wait_bell()` | Wait for events. |
| `expect_title()`, `expect_output()`, `expect_exit_code()` | Assert state. |
| `expect_bell_count()`, `expect_snapshot()` | Assert bells or snapshots. |
| `screenshot()` | Read text or save SVG or PNG. |
| `start_recording()`, `stop_recording()` | Record. |
| `close()`, `close_quiet()` | Close. |

Capture options: `background` and `transparent` (SVG, APNG, and GIF).

`restart(graceful_timeout=5000)` returns an `OpenResult` typed dictionary, preserving the last successful spawn's original working directory, options, and latest terminal size. The timeout is milliseconds after Ctrl-C before forced replacement; `0` skips the wait. Child exit preserves restart metadata; `close()` clears it. The terminal and automatic recording start fresh.

Constructor options: `backend`, `timeouts`, `profile`, `artifacts`, `recording`, `trace`, and `screen_history_limit`.

Use `trace={"mode": "on-failure", "directory": "traces"}`. Traces default to `"off"`. Users can open `trace.html` or replay `session.cast`; agents should read `trace.md`, `trace.json`, and `timeline.json`.

Failure artifact modes are `none`, `text`, `html`, and `all`. Use `include_recording=True` to include the cast.

## Input helpers

```python
await terminal.keyboard.press("Ctrl+C")
await terminal.mouse.click(10, 5, button="right", ctrl=True)
```

Keyboard: `press`, `down`, `repeat`, and `up`.

Named keys include arrows, Home, End, PageUp, PageDown, Insert, Delete, Backspace, Tab, Enter, Space, Escape, and F1 through F12. Join modifiers with `+`.

Mouse: `click`, `move`, `down`, `up`, `drag`, and `scroll`.

## Test helpers

```python
from tui_test.testing import terminal

async with terminal(program=("my-app",)) as app:
    await app.get_by_text("Ready").expect()
```

Helpers: `create_terminal`, `terminal`, `close_all_tracked`, `set_terminal_defaults`, `reset_terminal_defaults`, and `terminal_snapshot`.

## Errors

`ExpectationError`, `UsageError`, `NoSessionError`, and `InternalError` extend `TuiTestError`.

Full API: [bindings/python/README.md](https://github.com/microsoft/tui-test/blob/main/bindings/python/README.md)

---

# JavaScript

Use `@microsoft/tui-test` from JavaScript or TypeScript.

[Back to the skill](#tui-test)

## Start

```sh
npm install @microsoft/tui-test
```

```js
import { TuiTest } from "@microsoft/tui-test";

const terminal = TuiTest.ephemeral();
try {
  await terminal.run("my-app");
  await terminal.getByText("Ready").expect();
  await terminal.getByText("Continue").click();
} finally {
  await terminal.closeQuiet();
}
```

## Locators

```js
const locator = terminal
  .getByText("Settings")
  .getByText("Save", { direction: "after" })
  .unique();
```

| Method | Use |
| --- | --- |
| `getByText(text, options?)` | Match text or regex. |
| `getByStyle(style, options?)` | Match appearance; when chained, require it on the whole match. |
| `getByLink(uri, options?)` | Match an OSC 8 target; when chained, require it on every cell. `""` means unlinked. |
| `and(other)`, `or(other)` | Intersect/union cells, then form contiguous per-row runs. |
| `filter({ has?, hasNot? })` | Keep whole matches containing an inner match or containing none. |
| `any()` | Keep all matches. |
| `unique()` | Require one match. |
| `first()`, `last()`, `nth(index)` | Select a match. |
| `locations()`, `location()`, `count()`, `all()` | Read matches. |
| `wait({ state?, timeout? })` | Wait for visible or hidden. |
| `expect({ not?, timeout? })` | Assert. |
| `click(options?)` | Click. |
| `highlight({ timeout? })` | Highlight. |

Text options: `regex`, `full`, `whitespace`, and chained `direction`.

Style/link options are `full` and chained `direction`. Filter accepts locators
only; use `getByText()` for text containment. A partially linked text match
passes `filter({ has: terminal.getByLink(uri) })` but fails chained
`getByLink(uri)`. `.and(terminal.getByLink(uri))` returns its linked cells.
Appearance refinement skips blanks when the match has visible characters;
link refinement checks blanks too.

Composition requires operands from the same terminal instance. It is lazy,
uses one snapshot, and merges adjacent selected cells even from different
matches. Separate rows remain separate runs; composed text uses exact-grid
whitespace. Apply `first()`/`nth()` after composition to select final runs.
Any `full` branch makes the entire query use the full grid.

Click options: `button`, `alt`, `ctrl`, `shift`, `clicks`, and `timeout`.

## Session

| Method | Use |
| --- | --- |
| `open(options?)` | Open a shell. |
| `run(program, args?, options?)` | Run an app. |
| `restart(options?)` | Restart the session. |
| `submit(text?)` | Type and press Enter. |
| `type(text)`, `write(data)` | Send text or bytes. |
| `resize(cols, rows)` | Resize. |
| `signal(name)`, `kill()` | Stop the child. |
| `state()`, `text()`, `cells()` | Read terminal state. |
| `getCommand()`, `getOutput()`, `getExitCode()` | Read command state. |
| `getCwd()`, `getCursor()`, `getSize()`, `getTitle()` | Read terminal fields. |
| `getClipboard()` | Read the session clipboard. |
| `getBellCount()`, `getBellEvents()` | Read bells. |
| `waitCommand()`, `waitExit()`, `waitReady()`, `waitIdle()` | Wait for state. |
| `waitTitle()`, `waitClipboard()`, `waitBell()` | Wait for events. |
| `expectTitle()`, `expectOutput()`, `expectExitCode()` | Assert state. |
| `expectBellCount()`, `expectSnapshot()` | Assert bells or snapshots. |
| `screenshot()` | Read text or save SVG or PNG. |
| `startRecording()`, `stopRecording()` | Record. |
| `close()`, `closeQuiet()` | Close. |

Capture options: `background` and `transparent` (SVG, APNG, and GIF).

`restart({ gracefulTimeout: 5000 })` returns an `OpenResult`, preserving the last successful spawn's original working directory, options, and latest terminal size. The timeout is milliseconds after Ctrl-C before forced replacement; `0` skips the wait. Child exit preserves restart metadata; `close()` clears it. The terminal and automatic recording start fresh.

Constructor options: `backend`, `timeouts`, `profile`, `artifacts`, `recording`, `trace`, and `screenHistoryLimit`.

Use `trace: { mode: "on" | "off" | "on-failure", directory: "traces" }`.
Traces default to `off`. Users can open `trace.html` or replay `session.cast`; agents should read `trace.md`, `trace.json`, and `timeline.json`.

Failure artifact modes are `none`, `text`, `html`, and `all`. Use `includeRecording: true` to include the cast.

## Input helpers

```js
await terminal.keyboard.press("Ctrl+C");
await terminal.mouse.click(10, 5, { button: "right", ctrl: true });
```

Keyboard: `press`, `down`, `repeat`, and `up`.

Named keys include arrows, Home, End, PageUp, PageDown, Insert, Delete, Backspace, Tab, Enter, Space, Escape, and F1 through F12. Join modifiers with `+`.

Mouse: `click`, `move`, `down`, `up`, `drag`, and `scroll`.

## Test helpers

```js
import { withTerminal } from "@microsoft/tui-test/test";

await withTerminal({ program: ["my-app"] }, async (app) => {
  await app.getByText("Ready").expect();
});
```

Helpers: `createTerminal`, `withTerminal`, `closeAllTracked`, `setTerminalDefaults`, `resetTerminalDefaults`, and `terminalSnapshot`.

## Errors

`ExpectationError`, `UsageError`, `NoSessionError`, and `InternalError` extend `TuiTestError`.

Full API: [bindings/js/README.md](https://github.com/microsoft/tui-test/blob/main/bindings/js/README.md)

---

# Rust

Use `tui-test-rs` from Rust code and tests.

[Back to the skill](#tui-test)

```sh
cargo add tui-test-rs@0.1.0
```

```rust
use tui_test::{OpenOptions, Session};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let terminal = Session::new("example");
    terminal.open(OpenOptions::default())?;
    terminal.get_by_text("Ready").expect()?;
    terminal.get_by_text("Continue").click()?;
    terminal.close()?;
    Ok(())
}
```

Core types:

| Type | Use |
| --- | --- |
| `Session` | Own one terminal. |
| `SessionRegistry` | Manage named sessions. |
| `Locator` | Find, wait, assert, click, and highlight. |
| `MouseButton`, `MouseOptions`, `LocatorClickOptions` | Configure buttons and modifiers. |
| `Operation` | Run a terminal operation. |
| `OpenOptions`, `RunOptions` | Start a shell or app. |
| `Profile`, `Timeouts` | Set colors, scrollback, and timeouts. |
| `ExecutionContext`, `FailureArtifactOptions` | Attach diagnostic context and write failure artifacts. |
| `FailureDetails`, `FailureArtifactRef` | Inspect structured failures without parsing messages. |

Locator methods: `get_by_text`, `get_by_style`, `any`, `unique`, `first`, `last`, `nth`, `locations`, `location`, `count`, `all`, `wait`, `wait_hidden`, `expect`, `click`, and `highlight`. Option variants are `wait_with_timeout`, `expect_with`, `click_with`, and `highlight_with_timeout`.

Add `recording-raster` for APNG, GIF, and MP4. Add `ghostty`, `rio`, or `xtermjs` for another backend.

Raster output uses installed fonts. Add a `recording-font-jetbrains-mono*` feature to bundle one.

Use `ExecutionContext` with `FailureArtifactOptions` to write failure artifacts. `TuiTestError` exposes the structured details and artifact reference.

Full API: [docs.rs](https://docs.rs/tui-test-rs/latest/tui_test/)

---

# Recipes

[Back to the skill](#tui-test)

## Run a command

```sh
tui-test open
tui-test submit "npm test"
tui-test wait command
tui-test expect exit-code 0
```

## Drive an app

```sh
tui-test run my-app
tui-test expect text "Ready"
tui-test click text "Continue"
tui-test expect text "Done"
```

## Match relative text

```sh
tui-test click text "Save" --after-text "Settings" --match unique
```

```python
await (
    terminal
    .get_by_text("Settings")
    .get_by_text("Save", direction="after")
    .unique()
    .click()
)
```

```js
await terminal
  .getByText("Settings")
  .getByText("Save", { direction: "after" })
  .unique()
  .click();
```

## Wait for loading

```python
loading = terminal.get_by_text("Loading")
await loading.wait()
await loading.wait(state="hidden")
await terminal.get_by_text("Ready").expect()
```

## Click with modifiers

```sh
tui-test click text "Open" --button right --ctrl
```

```python
await terminal.get_by_text("Open").click(button="right", ctrl=True)
```

```js
await terminal.getByText("Open").click({ button: "right", ctrl: true });
```

## Wait for clipboard

```python
await terminal.wait_clipboard("copied")
```

```js
await terminal.waitClipboard(/copied/i);
```

## Keep failure artifacts

```sh
tui-test --failure-artifacts artifacts/failures \
  --failure-artifact-recording \
  expect text "Ready" --timeout 5000
```

```python
terminal = TuiTest(
    artifacts={
        "dir": "artifacts/failures",
        "on_failure": "all",
        "include_recording": True,
    },
    trace={"mode": "on-failure", "directory": "artifacts/traces"},
)
```

```js
const terminal = new TuiTest("test", {
  artifacts: {
    dir: "artifacts/failures",
    onFailure: "all",
    includeRecording: true,
  },
  trace: { mode: "on-failure", directory: "artifacts/traces" },
});
```

Users can open `failure.html` to view the failure. Agents should read `failure.md`, `failure.json`, and `timeline.json` instead.
