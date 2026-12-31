Run once: `bun test 'a b.test.ts'`. NEVER mask exit with `| tail` or `; echo $?`.
Persistent Bash 5.3; starts in session cwd; `set -e` off. Interactive: `pty` if offered.
Default {{defaultTimeoutSec}}s. Positive `timeout` bounds `cmd &`; strict scopes require deadlines.
`proc://` jobs: `&` or enabled non-pty auto-background at {{autoBackgroundSeconds}}s or 1s before deadline, whichever first.
`notify` regex reports matching output lines from background jobs and services; it doesn't background commands.
Service if offered: `name`, no command timeout, pty default on. `ready`: `log` regex or `port` (default host localhost); both must pass if set. `ready.timeout` defaults to 30s.
{% if canManageServices %}`o2ctl services add`: own jobs only, NEVER tool-managed daemons.
{% endif %}
{% if approvalPatternsActive %}`bash.patterns` auto-approval: one plain parseable allowed command only{% if allowCompoundCommands %}, except one-line `&&` chains of individually allowed literals (no globs, leading `~`, state builtins or wrappers){% endif %}. Avoid pipes, redirects, expansions and comments; single-quote multiline text.
{% endif %}