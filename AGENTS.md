# Development Rules

## Fork Rules

- 本仓库是上游仓库的 Fork。以本地 `upstream` 分支为上游基准；该分支必须跟踪 `upstream/main`，远端 `upstream` 为 `https://github.com/can1357/oh-my-pi.git`。
- CentOS 7 验收环境为 WSL2 中的 CentOS 7，源码目录固定为 `/root/oh-my-pi`。该目录的代码必须通过 Git 更新（fetch/pull/checkout），禁止从 Windows 工作树直接复制文件覆盖。
- `OMP_OFFLINE=1` 启用公司内网模式：停用 Web Search 和 `omp update`（含 `--check`），Browser 与普通模式一样按配置使用，保留已启用的内网 HTTP(S) 读取。`--offline` 只覆盖本次运行的模型离线设置，不启用公司内网模式。两者可并用，不能互相替代。
- 上游基线本身的缺陷（上游代码自身的问题）及其修复必须记录在 `upstream-bugfixes` 规格中：归档前为 `openspec/changes/<变更>/specs/upstream-bugfixes/spec.md`，归档后为 `openspec/specs/upstream-bugfixes/spec.md`。每条记录含基线、症状、根因、本地修复、验证、上游状态和移除条件；fork 自有功能实现的缺陷不记入，用户可见修复仍须写入对应包的 changelog。
- 上游基线测试失败时，只修复用户能感知到的真实业务缺陷；测试断言、测试夹具或基线测试自身的平台假设不算业务缺陷，不得修改上游基线测试代码来让失败消失。为适配 fork 自有行为（默认值、能力开关、bundled 资源、平台运行通道等）而调整测试不属于此禁止范围。
- 在满足 Fork 需求的前提下，必须选择与上游差异最小的实现。禁止过度设计或扩大改动范围；能改一个文件完成，就不要改两个。仅在确有必要时新增测试。
- 不得修改上游的 `docs/`。Fork 自身的需求文档只记录在 `openspec/`，新手使用指南只记录在 `fork-docs/OMP新手使用指南.md`。修改代码前，必须阅读 `openspec/` 中与当前需求相关的目录和文档。
- `openspec/`、根目录 `AGENTS.md`、`fork-docs/OMP新手使用指南.md`（新手使用指南与功能清单）和 `fork-docs/intranet-environment.md`（验收环境权威）是本项目的权威文档，未经用户明确授权不得修改。功能清单与规格冲突时以 `openspec/specs/` 为准。
- 新手使用指南面向第一次使用 OMP 的普通用户。优先写可直接照做的步骤和预期结果，少用术语。面向开发者和 AI 的环境约束写在 `fork-docs/intranet-environment.md`，需求和验收标准写在 `openspec/`。
- 代码审查默认不涵盖仓库中任何 `vendor/` 目录下的文件（含所有子目录）；仅在用户明确要求审查这些文件时，才将其纳入审查范围。
- 审查前按范围读取现行 OpenSpec 和适用项目规则。缺陷必须说明本次变更违反了哪项需求或既有用户可见契约，以及用户会看到什么后果；不得把有意设计、未承诺的行为或仅缺测试覆盖当成产品缺陷。
- 分开判断缺陷置信度、触发概率和用户影响，并写明受支持的触发场景。缺少目标环境依据的，只记为条件性风险。

### 测试与检查命令

默认只运行受**本次改动**影响的测试：覆盖改动行为及直接受影响的调用方。MUST 按用例或测试文件选择，NEVER 因未找到窄范围入口就扩大到全仓或整个 fork 基线。格式化和静态检查维持原规则，默认不加 `OMP_FORCE_RUST_TASKS`：

```bash
bun run fmt:ts        # 含 Rust 改动时改用 bun run fmt
bun run check
```

- TypeScript：用 `bun test <测试文件>`，必要时用 `-t` 限定用例；受影响的子进程或运行时加载用例直接按文件运行。
- Rust：用 `bun run test:rs -E 'test(用例名)'` 或 `-E 'package(crate名)'` 选出受影响范围；NEVER 默认运行无过滤的 `bun run test:rs`。

仅当用户明确要求跑全部测试时：

```bash
bun run fmt
OMP_FORCE_RUST_TASKS=1 bun run check   # Rust 门禁：rustfmt --check + clippy -D warnings
OMP_FORCE_RUST_TASKS=1 bun run test    # 全量本地 TS + Rust 测试（nextest --workspace + doctest）
```

- 变量逐条生效；PowerShell 需先 `$env:OMP_FORCE_RUST_TASKS=1`。
- `bun run test` 是全量本地 TS + Rust，不是 fork 改动范围。
- 禁止 `tsc`；Rust 测试须走 `bun run test:rs`，禁止裸 `cargo test`。
- TUI 显示和交互测试优先复用现有进程内真实 `InteractiveMode` 测试（`test/helpers/mode-terminal.ts`、`test/interactive-terminal-e2e.test.ts`），用 `bun test` 运行；Windows 同样适用。
- 审查终端显示效果时，必须用 `packages/coding-agent/test/fixtures/tui-replay/tool-coverage/` 下的原始会话回放数据生成并实际查看渲染画面，禁止只看文字输出或测试结果。以电脑端 120×40、160×60 为主，100×30 检查兼容性，不针对极窄、极矮窗口专门优化。
  生成回放（仓库根目录，PowerShell）：`$env:OMP_COMPACT_CAPTURE = "$env:TEMP\omp-preview"; bun test packages/coding-agent/test/compact-tui-replay.test.ts -t "session.jsonl at (120x40|160x60|100x30)"`
  打开回放：`Start-Process "$env:TEMP\omp-preview\session-120x40.html"`，逐帧查看相关场景或用「保存 PNG」导出后查看；其他尺寸替换文件名中的 `120x40`。
- 只有需要验证真实 PTY/ConPTY 行为（尺寸、粘贴、鼠标等），且现有测试覆盖不到时，才先用 `bun run dev` 启动，再用 `tui-test` 做本机验收；不得为此编译完整二进制。
- `tui-test` 是可选的本机验收工具，不是强制测试入口。

## Default Context

This repo contains multiple packages, but **`packages/coding-agent/`** is the primary focus. Unless otherwise specified, assume work refers to this package.

`.cnb.yml` 与 `.ide/Dockerfile` 是 CNB 云端开发环境文件，不属于产品交付/用户功能；修改它们不需要产品规格。

**Terminology**: When the user says "agent" or asks "why is agent doing X", they mean the **coding-agent package implementation**, not you (the assistant). The coding-agent is a CLI tool — questions about its behavior refer to code in `packages/coding-agent/`, not your current session.

### Package Structure

|Package|Description|
|---|---|
|`packages/ai`|Multi-provider LLM client with streaming support|
|`packages/catalog`|Model catalog: bundled models.json, provider descriptors, model identity/classification|
|`packages/agent`|Agent runtime with tool calling and state management|
|`packages/coding-agent`|Main CLI application (primary focus)|
|`packages/tui`|UI library: reactive JSX nodes, terminal and native (TSP) renderers, terminal driver, text, theme|
|`packages/natives`|Bindings for native text/image/grep operations|
|`packages/stats`|Local observability dashboard (`omp stats`)|
|`packages/omptype`|ArkType-compatible schema validation with a lazy JIT runtime|
|`packages/utils`|Shared utilities (logger, streams, temp files)|
|`crates/natives`|Rust crate for performance-critical text/grep ops|
|`site`|omp.sh landing page and docs (React/Vite; separate install, not a workspace member); `bun run site:deploy` deploys to Cloudflare Pages.|

**Catalog import convention**: code in this repo imports catalog _values_ (bundled models, model-thinking helpers, identity, descriptors, model manager/cache) from `@oh-my-pi/pi-catalog/<module>` — never via `@oh-my-pi/pi-ai`. The pi-ai barrel re-exports only the model/effort _types_ its own signatures use (`Model`, `Api`, `ThinkingConfig`, `Effort`, …); type-only imports of those from `@oh-my-pi/pi-ai` are fine.

## 面向产品使用者和决策者的沟通规则

- 用户是产品使用者和决策者，不是代码或文档的编写者。不得假设用户熟悉代码实现、文档结构、测试细节或历史设计决策。
- 用户负责明确产品需求、判断实际效果和作出关键决策。AI 在授权范围内负责技术调查、代码实现、文档维护和验证，不得将这些工作转交给用户。
- 默认用中文回复，围绕实际使用场景、用户可感知的行为和决策影响沟通。
- 先说结论和实际影响，再说实现细节。描述问题时，先说在什么情况下会发生什么，再解释原因。
- 第一次提到缩写、内部模块或技术术语时，用一句话解释它在当前问题里是做什么的。不要只列文件名、函数名或测试名来代替解释。
- 如果一句话仍然难以说清，用一个具体输入或操作举例。涉及行为变化时，说明同一个例子修改前后各会发生什么。
- 汇报改动时，说明改了什么、为什么改、实际验证了什么。如果有影响判断的假设或未验证的情况，明确写出来。
- 说明验证结果时，区分读过代码后作出的判断、自动测试通过所覆盖的行为，以及在目标环境实测观察到的结果。按实际做过的检查和覆盖范围报告。
- 写文档时，从读者要完成的操作和预期结果讲起。写测试说明时，解释测试保护了什么可观察的行为，以及它失败意味着什么。
- 简单任务用几句话交代结果即可。只有理解原因、审查改动或作决定需要时，再展开技术细节。
- 当我说「没看懂」或「说人话」，请换成一个具体操作，说明改动前后我分别会看到什么，不要把原话换个说法再讲一遍。

## 改动边界

- 执行高风险改动前，先用具体场景说明影响和能否回退，再征得我确认。例如删除或覆盖用户数据、执行不可逆的数据迁移、破坏现有用法的兼容性，或放宽权限。对于我已经明确授权的具体改动，无需重复确认。

## GitHub

- Before posting a GitHub comment or creating an issue, MUST show the target and proposed text and obtain user confirmation. An explicit instruction to post supplied text to a specified target already counts as confirmation.
- A request to address or fix PR feedback permits drafting replies, not posting them without confirmation. A request only to get or check comments is read-only.
- When authorized to resolve review feedback, MUST verify the fix, obtain approval for a factual reply citing the change and verification, and post it in the existing thread before resolving. NEVER resolve if the reply is unapproved or posting fails.
- Permission to work on a PR does not authorize unrelated comments or issue creation.

### Pull requests

When authorized to create or edit a contributor-submitted PR, follow the checklist below. RoboOMP-managed PRs follow their dedicated workflow and enforced body format in `python/robomp/src/prompts/system_append.md` instead.

- MUST read `CONTRIBUTING.md` and `.github/PULL_REQUEST_TEMPLATE.md` first. Preserve the template sections and checklist, including when shortening an existing description.
- MUST obtain at least one sentence written by the contributor in their own words explaining what changed and why, as required by `CONTRIBUTING.md`. If it is missing, ask the contributor; NEVER generate a substitute. Preserve that sentence during edits.
- For user-facing changes, MUST follow the [Changelog](#changelog) attribution rules. Internal issue fixes keep their issue links. For external contributions, add the PR link and contributor credit after GitHub assigns the number, then push the entry before marking the changelog checklist item complete.
- MUST read back the published PR description after creating or editing it. Check only verified checklist items; explain skipped or inapplicable checks in `Testing`.

## Code Quality

- No `any` unless absolutely necessary.
- **NEVER use `ReturnType<>`** — use the actual type name.
- **NEVER use inline imports** — no `await import()`, no `import("pkg").Type` in type positions, no dynamic type imports. Always top-level.
- Check `node_modules` for external API types instead of guessing.
- **Barrel exports**: prefer `export * from "./module"` over named re-exports, including `export type { ... } from`. In pure `index.ts` barrels, use star re-exports even for single-specifier cases. If stars create ambiguity, remove the redundant export path; do not keep duplicates.
- **Class privacy**: use ES `#private` fields; leave externally accessible members bare. **No `private`/`protected`/`public` keyword on fields or methods**, except on **constructor parameter properties** where TypeScript requires it (e.g. `constructor(private readonly session: ToolSession)`).
- **Promises**: use `Promise.withResolvers()` instead of `new Promise((resolve, reject) => ...)`.
- **Prompts**: never build prompts in code (no inline strings, template literals, or concatenation). Prompts live in static `.md` files; use Handlebars for dynamic content. Import them via `import content from "./prompt.md" with { type: "text" }` — not `readFile`.
- **Judge questions**: one JSON file per feature (`src/prompts/judge/<feature>.json`) maps question ids to `{ instructions, criteria? }`. Load it with `judgeQuestions(file)` from `@oh-my-pi/pi-ai`; fill Handlebars instructions with `renderQuestion(question, context)`. `criteria` sets the kind: a list of levels → score, omitted or `true`/`false` keys only → yes/no, any other labels → choice (`{}` when the caller supplies the labels). Choice labels and answer types come from the JSON keys.
- **Worker scripts**: workers re-enter the CLI entrypoint; never spawn separate worker entry modules. `cli.ts` declares itself as the worker host at startup (`declareWorkerHostEntry()` from `@oh-my-pi/pi-utils/env`) and dispatches hidden argv selectors (`__omp_worker_stats_sync`, `__omp_worker_tab`, `__omp_worker_js_eval`, `__omp_worker_tiny_inference`) before loading the command registry. Spawn sites use:
  ```ts
  import { workerHostEntry } from "@oh-my-pi/pi-utils";
  const hostEntry = workerHostEntry();
  const worker = hostEntry
    ? new Worker(hostEntry, { type: "module", argv: ["__omp_worker_<name>"] })
    : new Worker(new URL("./<worker>.ts", import.meta.url).href, {
        type: "module",
      });
  ```
  When the process was started from the omp CLI — source `cli.ts`, npm-bundle `dist/cli.js`, or compiled binary — `workerHostEntry()` is `Bun.main` and the worker re-enters the single entry module, so no per-worker `--compile` entrypoints or bundle entries exist. Outside a CLI host (`bun test`, SDK embedding, standalone `omp-stats`) it returns `null` and the direct-module fallback loads the worker source. New worker kinds MUST add their selector to the dispatch table in `cli.ts` and keep the fallback branch.
  History: `with { type: "file" }` only copied the entry as a raw asset (workers crashed silently in compiled binaries — issues #1011, #1027), and the later literal-path + extra-entrypoint pattern required keeping spawn literals and two build scripts in sync (issue #1150). The smoke probe below is the live validation of this contract.
  Validate any new worker with the dedicated smoke probe: `omp --smoke-test` spawns the stats sync worker and the tiny-model subprocess, pings them, and exits — it's wired into `ci:test:smoke` and `scripts/install-tests/run-ci.sh` so binary, source-link, and tarball installs all exercise it. Add a sibling smoke if the new worker is on a different module graph.

## Central Utilities

Before writing a helper, check whether one already exists — `packages/coding-agent/src/utils/`, `@oh-my-pi/pi-utils`, `@oh-my-pi/pi-tui`, and the domain modules next to your callsite. This applies to **everything**: VCS wrappers, formatting/truncation/path-display helpers, image handling, clipboard, streams, temp files, caching. The central versions carry hardening a fresh copy always loses (timeouts, output caps, non-interactive env, lock avoidance, caching, TUI sanitization).

- Search first: `grep` for the operation before implementing it. Two implementations of the same thing is a bug even when both work.
- Examples of the pattern: `@oh-my-pi/pi-natives/vcs` and `src/utils/active-repo-context.ts` are the only sanctioned way to run git/jj (`import * as vcs from "@oh-my-pi/pi-natives/vcs"` — never hand-spawn via `$`/`Bun.spawn`); rendering goes through the helpers in TUI Sanitization below (`replaceTabs`, `truncateToWidth`, `shortenPath`, `PREVIEW_LIMITS`) rather than ad-hoc string math.
- Missing capability? Extend the central helper (new option, new sub-function on the namespace) and call it — don't fork its logic locally.

## Bun Over Node

Use Bun APIs where they provide a cleaner alternative; fall back to `node:*` only for what Bun doesn't cover. **Never spawn shell commands for operations with proper APIs** (e.g., don't `Bun.spawnSync(["mkdir", "-p", dir])` — use `mkdirSync`).

### Quick reference

|Operation|Use|Not|
|---|---|---|
|File read/write|`Bun.file()`, `Bun.write()`|`readFileSync`, `writeFileSync`|
|Spawn process|`` $`cmd` ``, `Bun.spawn()`|`child_process`|
|Sleep|`Bun.sleep(ms)`|`setTimeout` promise|
|Binary lookup|`$which("git")` from `@oh-my-pi/pi-utils`|`spawnSync(["which", "git"])`|
|HTTP server|`Bun.serve()`|`http.createServer()`|
|SQLite|`bun:sqlite`|`better-sqlite3`|
|Hashing|`Bun.hash()`, `Bun.password.*`, WebCrypto|`node:crypto`|
|Path resolution|`import.meta.dir`, `import.meta.path`|`fileURLToPath` dance|
|JSON5|`Bun.JSON5.parse()` / `.stringify()`|`json5` package|
|JSONL|`Bun.JSONL.parse()` / `.parseChunk()`|`text.split("\n").map(JSON.parse)`|
|String width|`Bun.stringWidth()`|`get-east-asian-width`, custom|
|Text wrapping|`Bun.wrapAnsi()`|custom ANSI-aware wrappers|

### Process execution

Prefer Bun Shell (`` $`cmd` ``) for simple commands:

```typescript
import { $ } from "bun";

const result = await $`git status`.cwd(dir).quiet().nothrow();
if (result.exitCode === 0) {
  const text = result.text();
}

$`do-stuff ${tmpFile}`.quiet().nothrow(); // fire and forget
```

Methods: `.quiet()`, `.nothrow()`, `.text()`, `.cwd(path)`.

Use `Bun.spawn`/`Bun.spawnSync` only for: long-running processes (LSP, kernels), streaming stdin/stdout/stderr (SSE, JSON-RPC), or process control (signals, kill, complex lifecycle).

When using `pipe` mode, cast the stream:

```typescript
const child = Bun.spawn(["cmd"], { stdout: "pipe", stderr: "pipe" });
const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
```

### Node module imports

Always use **namespace imports** for `node:fs`, `node:path`, `node:os`:

```typescript
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
```

- Async-only file → `node:fs/promises`.
- Needs both sync and async → `node:fs`, then `fs.promises.xxx` for async.

### File I/O

Prefer Bun:

```typescript
const text = await Bun.file(path).text();
const data = await Bun.file(path).json();
await Bun.write(path, data); // auto-creates parent dirs
```

Use `node:fs/promises` for directory ops (`fs.mkdir`, `fs.rm`, `fs.readdir`) — Bun has no native directory APIs. Avoid sync APIs in async flows; use sync only when forced by a synchronous interface.

**Anti-patterns:**

- `existsSync`/`readFileSync`/`writeFileSync` in async code → `Bun.file()` APIs.
- `mkdir(dirname(path), …)` before `Bun.write(path, …)` → redundant; `Bun.write` handles it.
- `if (await file.exists()) { await file.json() }` → two syscalls plus race. Use try-catch with `isEnoent`:
  ```typescript
  import { isEnoent } from "@oh-my-pi/pi-utils";
  try {
    return await Bun.file(path).json();
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
  ```
- Multiple `Bun.file(path)` handles for the same path (including across `checkX`/`loadX` helpers).
- `Buffer.from(await Bun.file(x).arrayBuffer())` → `await fs.readFile(path)`.
- Existence check + try-catch around the same read → drop the existence check.

### Streams

Prefer centralized helpers:

```typescript
import { readStream, readLines } from "./utils/stream";
const text = await readStream(child.stdout);
for await (const line of readLines(stream)) {
  /* ... */
}
```

Manual reader loops only when the protocol requires it (SSE, streaming JSON-RPC).

### Misc

- **Sleep**: `await Bun.sleep(ms)`, never `new Promise(r => setTimeout(r, ms))`.
- **Password hashing**: `Bun.password.hash(pw, "bcrypt")` / `Bun.password.verify(pw, hash)`.
- **String width**: `Bun.stringWidth(text, { countAnsiEscapeCodes?: false })`.
- **Wrapping**: `Bun.wrapAnsi(text, width, { wordWrap, hard, trim })`.

## Model/Provider Policy Lives in KDL

**NEVER hard-code model- or provider-conditional policy in TypeScript.** No `id.includes("claude")`, no model-name regexes, no per-model lookup tables (effort ladders, pricing, context windows, modalities, API routing, quirk flags). All of it belongs in the KDL rule tree at `packages/catalog/src/compat/rules/`, compiled by `bun run gen:compat` into the committed `rules.json` and resolved at build time via `resolveModelPolicy`/`buildModel`.

Ownership strata (see `src/compat/rules/README.md`):

- `taxonomy/*.kdl` — identity: class membership, families, revision extraction, reviewed overrides, suffix collapse.
- `classes/*.kdl` — model-lineage truths (behavior inherent to a model line, on any host).
- `providers/*.kdl` — deployment contracts (behavior a host imposes), plus documented exact-id residue.
- `runtime/behavior.kdl` — heuristics that run before/outside exact model lookup (`api-routes`, `model-limits`, `exclude-models`, `pricing-peer`, hosted defaults).

Rules for TS code:

- Branching on model identity in TS is allowed **only** through structured facts from `classifyModel()` (`class`/`family`/`revision`/effort facts) — never through string matching on ids, and prefer a KDL axis when one can express the policy.
- Discovery mappers map authoritative upstream fields as reported; seed neutral values only for fields the upstream omits or misreports **and** KDL explicitly owns via a correction axis (`input-modalities`, `cost-patch`, `limits-patch`, `context-window-floor`, thinking axes). Assert rule-owned corrections through `buildModel`; raw discovery specs remain the right assertion surface for parsing/normalization contracts.
- An id that no selector can isolate gets an exact-id `models` residue rule with a comment — never a special case in TS.
- Equal-rank rule overlaps throw `AmbiguousOverlapError` at resolve time; fix with an explicit `priority=` in KDL, not code.
- After editing rules: `bun run gen:compat` and commit `rules.json` alongside the `.kdl` change.

## Changing a Setting's Default

Changing the default of any setting shown in `/settings` MUST come with an entry in `DEFAULT_CHANGES` (`packages/coding-agent/src/modes/default-changes.ts`): after the update, omp asks users who set their own value whether to keep it or try the new default. Users on the default move to the new one without a question. `bun check` fails without an entry.

- Write four short texts for the user, in terms of what they will notice: `about` (what the setting decides), `before` (what omp does under the old default), `now` (what it does under the new one), `why` (why they might want the new default). Read the code behind both values first; NEVER guess from the setting's name or copy its description.
- `why` names a benefit for the user, not for the implementation. If the new default costs them something, say so in `now`.
- Keep `about` to one line and the rest short: everything must fit an 80x24 terminal (a test checks).
- Changed defaults are tracked per setting in `~/.omp/agent/seen-defaults.json` (never in `config.yml` or `CURRENT_SETUP_VERSION`) — do not bump `CURRENT_SETUP_VERSION` for a default change.
- For booleans and 2-value enums, any non-default override is prompted; for 3+ enums, strings, numbers, arrays, and records, only users whose value matches a prior default are prompted by default — pass `{ audience: "any" }` only when a new default warrants prompting custom-value users too.
- NEVER delete or edit the entry of a released change; append another. Old entries let users who skipped releases get accurate copy for their value.
- Changing a default again before its first change is released: update the unreleased entry's `now`/`why` (or append a second entry if a canary already shipped the intermediate default).
- Write `{ unannounced: "<reason>" }` instead of the texts only when nobody should be prompted (e.g. a silent or internal change where asking would not make sense).
- NEVER edit `packages/coding-agent/scripts/setting-defaults.json` to silence the check: it records the last release's defaults, and only the release script updates it.

## Shell Command Behavior Lives in the Builtins

**NEVER pattern-match bash command text in TypeScript** to detect, rewrite, or annotate what a command does (flag misuse, argument quirks, output fixes). Regexes and tokenizers over the raw string miss quoting, expansion, variables, aliases, and wrappers (`xargs`, `timeout`), and drift from the utility's real argument model.

Fix the command in its Rust builtin, `crates/builtins/src/<cmd>.rs`: `rewrite_argv` sees the expanded argv before clap parses it and can refuse with a usage error; `run` owns output and diagnostics. Derive flag facts (which options take values, aliases) from the utility's clap `Command`, never a copied table. Example: `refuse_grep_recursion` in `crates/builtins/src/rg.rs` rejects grep-style `rg -rn`.

## Generated Files

**NEVER edit `packages/catalog/src/models.json` directly.** It is generated from upstream sources (stencil.so, provider catalog discovery, OpenCode docs) by `packages/catalog/scripts/generate-models.ts` and the descriptors/resolvers in `packages/catalog/src/provider-models/`. Hand-edits get overwritten on the next regen. The same applies to `packages/catalog/src/compat/rules.json`, compiled from the KDL tree by `bun run gen:compat`.

To change an entry, fix the source:

- **Model/provider policy** (identity, thinking ladders, wire quirks, modality/limit/pricing corrections, API routing, roster exclusions) → the KDL tree in `packages/catalog/src/compat/rules/` (see the section above).
- **Provider catalog entries** (default model, discovery factory/flags) → the `CATALOG_PROVIDERS` table in `packages/catalog/src/provider-models/descriptors.ts`.
- **Discovery/request plumbing** (endpoint shapes, auth, response parsing) → the mappers in `packages/catalog/src/provider-models/openai-compat.ts`.
- **Generator wiring** (upstream merges, premium multipliers, post-processing order) → `packages/catalog/scripts/generate-models.ts`.

Regenerate with `bun run gen:compat` and/or `bun run gen:models` and commit the generated files alongside the source change. Add a regression test against the **rule/descriptor/mapper**, not the bundled JSON, so it survives upstream metadata shifts.

## Logging and CLI Output

Code that may run while the TUI, RPC, SDK, workers, or background runtimes are active MUST NOT use `console.log`/`error`/`warn`; it corrupts rendering or protocols. Use the centralized logger:

```typescript
import { logger } from "@oh-my-pi/pi-utils";

logger.error("MCP request failed", { url, method });
logger.warn("Theme file invalid, using fallback", { path });
logger.debug("LSP fallback triggered", { reason });
```

Logs go to `~/.omp/logs/omp.YYYY-MM-DD.log` with automatic rotation; `bun test` processes write theirs to a per-user `omp-test-logs-<uid>/` under the OS temp dir instead. Standalone CLI commands that exit without entering the TUI MAY use `console.*` or process streams for intentional user-facing output. Keep structured stdout clean. This exception is semantic, not filename-based; shared code must use `logger` or an explicit output sink.

## TUI Sanitization

All text displayed in tool renderers must be sanitized. Raw content (file contents, error messages, tool output) breaks terminal rendering: tabs → visual holes, long lines → overflow, paths → leak home directory.

**Rules:**

- **Tabs → spaces** via `replaceTabs()` (from `@oh-my-pi/pi-tui/text/width` or `src/utils/text-width.ts`).
- **Truncate** lines with `truncate()` (`@oh-my-pi/pi-tui/text/width`) / `truncateToWidth()` (`src/utils/text-width.ts`). Use `TRUNCATE_LENGTHS` constants (`src/utils/render-utils.ts`).
- **Shorten paths** with `shortenPath()` (`src/utils/render-utils.ts`; replaces home with `~`).
- **Preview limits** from `PREVIEW_LIMITS` (`src/utils/render-utils.ts`). No ad-hoc numbers.

**Apply to every render path**, not just the happy one:

- Success output (file previews, command output, search results).
- **Error messages** — these often embed file content (e.g., patch failure messages include unmatched lines). If a message contains file content, it needs `replaceTabs()`.
- Diff content (added and removed).
- Streaming previews.

### Streaming tool previews

Tool-call previews can have **multiple render paths**. If you add preview-only fields or depend on partially streamed args, update every path — not only the final renderer. Streamed argument buffers decode into display args via `decodeStreamedToolArgs` / `ToolArgsRevealController` (`modes/controllers/tool-args-reveal.ts`); both the live event path and transcript rebuilds must go through them — never spread provider-parsed `arguments` next to a raw `__partialJson` (parsed args lag the stream by a throttled parse window).

For the bash tool specifically:

- The pending preview may need raw `partialJson`, not just parsed `arguments`. Parsed args lag until a JSON object closes, which makes inline env assignments appear only at the end.
- Preserve preview-only fields (e.g. `__partialJson`) through `modes/controllers/event-controller.ts`, transcript rebuilds in `modes/utils/ui-helpers.ts`, and merged call/result rendering in `ui/transcript/tool-block.tsx`. Missing one path causes inconsistent previews.
- `ToolCall.#buildRenderContext()` (`ui/transcript/tool-block.tsx`) for bash must work even before a result exists — the renderer uses call args plus render context to show the command preview while streaming.
- Verify both live streaming and rebuilt transcript paths after any bash preview change. A fix in one path does not fix the other.

## Commands

- NEVER commit unless asked.
- Never use `tsc`/`npx tsc` — always `bun check`.
- **Sync dependencies before attributing check failures to `main`.** Run `bun install --frozen-lockfile` in fresh worktrees, after pulls or rebases that change `package.json` or `bun.lock`, and before dismissing `oxfmt`, `oxlint`, or type-check failures on untouched files. Use plain `bun install` only when changing dependencies. Copy-on-write worktrees can carry stale dependencies; plain Git worktrees lack them.
  - Keep install scripts enabled (including in `.npmrc`), or run `bun run prepare` afterward to generate the export viewer and browser relay assets.
  - Never symlink another checkout's `node_modules`; workspace packages would resolve back into that checkout.
- Never run `cargo test` directly. `bun run test:rs` with nextest selectors runs only the selected tests and skips the workspace doctest pass. Without selectors it runs workspace nextest and doctests; that requires explicit user authorization.
- 门禁取证：保存获准运行的测试的完整日志；按「合并引入 / 平台环境 / 既有问题」分清失败原因后一次修复，只重跑受修复影响的用例。不要依据截尾日志决定下一步。
- 修复与复现使用用户真实环境（尤其 `TEMP` 所在磁盘）；不得改环境变量让失败消失。
- `check:rs` 的 `opusic-sys` 构建脚本需要 Ninja：Windows 将 VS 2022 BuildTools 的 `Common7/IDE/CommonExtensions/Microsoft/CMake/Ninja` 加入 PATH；只有 `cmake` 会 exit 101。
- Rust 构建不要与时序敏感（子进程、5s 超时）的 TS 测试并发；Windows 句柄 EBUSY 用 `removeWithRetries()`，测试抖动先单文件复现。
- `bun check`'s Rust half runs only when the branch changed a Rust-affecting file (`*.rs`, `crates/`, Cargo/toolchain files) since its merge base with `upstream/main` or `origin/main`, committed or not; it always runs in GitHub Actions, when that cannot be determined (e.g. shallow clone), or with `OMP_FORCE_RUST_TASKS=1`.
- Merge commits (maintainer merges of PRs) follow: `Merge PR #<number>: <conventional PR subject> (@<author>)` — e.g. `Merge PR #6386: feat(catalog): add native Meta Model API provider (@eggpeat)`.

## Rust Build Profiles

Profiles live in the root `Cargo.toml`; `.cargo/config.toml` carries the settings Cargo.toml cannot express. Both are committed, so no local `~/.cargo/config.toml` is required.

|Profile|Use|
|---|---|
|`dev`|Default. Line tables for our crates, no debuginfo for deps, deps at `opt-level = 2`.|
|`release`|Shipping build: fat LTO, 1 codegen unit, stripped.|
|`local`|Fast local release iteration: thin LTO, 16 codegen units, incremental.|
|`profiling`|`release` codegen with symbols kept, for `perf`/`samply`/Instruments.|
|`ci`|Thin LTO, no debuginfo, stripped.|

**Never set `split-debuginfo = "off"` on a profile that has debuginfo.** On Mach-O the linker never merges DWARF into the executable — it writes a debug map (`N_OSO`) pointing at the `.o` files, and `"unpacked"` is what keeps those files. With `"off"` every backtrace frame in our own crates silently loses `file:line`; the `panicked at foo.rs:3` header still prints (that is `#[track_caller]`, not debuginfo), which makes the loss easy to miss. `ci` may use `"off"` only because it sets `debug = false`.

`embed-metadata = false` (in `.cargo/config.toml`) keeps crate metadata in `.rmeta` instead of duplicating it into every rlib — measured 196 MB → 130 MB on a reqwest-sized graph at identical build times. Its accepted spelling is toolchain-coupled; keep it in sync with `rust-toolchain.toml`.

Rejected, with measurements, so nobody re-litigates them: **sccache** (cannot cache incremental, bin, or proc-macro crates — measured slower than not using it), **mold** (ELF-only; no Mach-O support), and **`panic = "abort"` on `dev`** (Cargo ignores `panic` for the test profile, so the whole dep graph builds twice — 131 MB → 214 MB).

## Testing Guidance

Test the contract the system exposes — not the easiest internal detail to assert.

- Every new test must defend one **concrete, externally observable contract**: behavior, output shape, state transition, error mapping, or a regression-prone parsing boundary. If you cannot name the contract, do not add the test.

### Good vs. bad test filter

- **Name the failure mode.** Every test MUST state what a consumer observes if it regresses. Cannot name one? NEVER add it.
- **Good: transformation.** One fixture MAY prove parse/render/normalize/encode/resolve behavior when output is computed, not echoed.
- **Good: branch or boundary.** Distinct inputs, empty values, malformed input, version/provider routing, and state transitions MUST prove distinct outcomes.
- **Good: external contract.** Exact bytes/shape MAY be asserted when a provider, parser, protocol, or persisted consumer reads them.
- **Good: precedence or negative contract.** Keep explicit `false`/override-wins assertions and required absence only when they prevent a documented leak, downgrade, 400, or incompatible wire field.
- **Good: regression.** A repro MUST trigger the prior real failure path and assert the corrected observable result.
- **Bad: static echo.** NEVER test a constructor/builder merely copied a fixture or baked constant into an in-memory config/metadata field.
- **Bad: success passthrough.** NEVER assert `fn(x) === x` when `x` was already supplied/declared valid; assert a transform, rejection, or downstream effect instead.
- **Bad: wording/defaults.** NEVER assert prompt/UI boilerplate, a default literal, object existence, non-empty output, or length growth without a consumer contract.
- **Bad: duplicate rows.** Parameterized/loop rows MUST each cover a distinct branch, provider/model path, or consumer contract; delete same-path duplicates.
- **Metadata exception.** Exact metadata, identity, ordering, or `undefined` MAY remain only when a downstream consumer depends on it and the test establishes branch, precedence, negative-contract, wire, or regression evidence.
- **Termination exception.** For cyclic/large inputs, assert a bounded output, surfaced error, or state change; bare `not.toThrow()` is insufficient.
- No placeholder tests, tautologies, or "the code ran" assertions (`expect(true).toBe(true)`, bare `not.toThrow()`, non-empty string checks, length-grew checks, "prompt exists" checks without semantic assertion).
- Prefer contract-level tests over implementation details. Avoid asserting internal helper wiring, field assignment, singleton identity, incidental ordering, prompt boilerplate, or passthrough option forwarding unless another component depends on that exact detail.
- Don't duplicate coverage across abstraction levels. If an integration test already proves the behavior, drop the narrower unit test that restates it through mocks.
- Tests **must be full-suite safe**, not just file-local safe. No long-lived file-wide mutations of `Bun.*`, `process.platform`, `process.env`, or `Bun.env` when a narrower seam exists. Prefer per-test `vi.spyOn(...)` with `vi.restoreAllMocks()` in `afterEach`. A test that passes alone but poisons later files is broken.
- **Never use `mock.module()`**. Bun's `mock.module()` mutates the global module registry and leaks across files ([oven-sh/bun#12823](https://github.com/oven-sh/bun/issues/12823)). Use `spyOn` on the imported module object instead. For pass deps, import the pass and spy on `.run`. For package deps, namespace-import and spy on the exported function.
- For lifecycle/stateful code, prefer one test per invariant or transition over several tiny tests asserting one field each from the same transition.
- For error handling, trigger the real failure path and assert the surfaced contract — don't instantiate error classes directly or inspect internal metadata.
- Smoke tests are acceptable only when they catch a failure mode narrower tests would miss. "Package boots" or "command starts" alone is not enough.
- Assert exact strings, ordering, and formatting only when downstream code parses or depends on the exact bytes. Otherwise assert semantic content.
- Compile-time guarantees → type checks/type tests, not runtime placeholders.
- **Never source-grep.** A test that reads an implementation file (`.ts`/`.rs`/build script) and asserts on its _text_ — `expect(src).toContain("someCall()")`, `.toMatch(/import .../)`, `.not.toContain("oldName")`, or "comment must say X" — is banned. It tests how code _looks_, not what it _does_: it breaks on harmless refactors (comment reflow, rename, import reorder) and passes while the behavior is broken. Assert the observable contract instead (run the code, check output/state/error), use the runtime smoke probe for wiring you cannot exercise in-process, and enforce structural invariants (no value-import of X, no self-import) with a type test or an oxlint rule — never a string scan of the source. (Reading a file your code _wrote_ — apply-patch result, generated bundle, temp fixture — and asserting on that output is fine; that is behavior, not a source grep.)
- Don't add tests for tiny low-risk changes unless they protect a real contract or fix a regression-prone edge case.
- Run only tests affected by the current change unless the user explicitly requests a broader gate.

## Changelog

Location: `packages/*/CHANGELOG.md` (per package).

**Format** — sections under `## [Unreleased]`:

- `### Breaking Changes` (first if present)
- `### Added`
- `### Changed`
- `### Fixed`
- `### Removed`

**Rules:**

- New entries always go under `## [Unreleased]`.
- Entries are one line, brief, and user-facing: lead with what the user will see or can now do. Root-cause narration and implementation detail belong in the commit/PR, not the changelog.
- Never modify already-released sections (e.g., `## [0.12.2]`) — they are immutable.
- Don't flag changelog section order or formatting in reviews or PRs — `bun run release` runs `fix-changelogs` which normalizes everything automatically.

**Attribution:**

- Internal (from issues): `Fixed foo bar ([#123](https://github.com/can1357/oh-my-pi/issues/123))`.
- External contributions: `Added feature X ([#456](https://github.com/can1357/oh-my-pi/pull/456) by [@username](https://github.com/username))`.

## Releasing

1. Ensure all changes since last release are in each affected package's `[Unreleased]` section.
2. Run `bun run release`.

The script handles version bump, CHANGELOG finalization, commit, tag, publish, and adding new `[Unreleased]` sections.
