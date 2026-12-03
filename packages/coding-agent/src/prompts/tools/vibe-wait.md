Blocks until ONE watched session finishes its current turn, the timeout elapses, or you are interrupted — not until all finish. Re-issue to keep waiting.

Turn results normally deliver themselves; you NEVER need this to receive output. Use it only when you are completely blocked and cannot direct any other session.

- `sessions` — ids to watch. Omit to watch every session with a turn in flight.
- `timeout` — seconds to wait. Defaults to 10 minutes if session IDs are given, subject to the configured tool timeout cap. With no IDs it defaults to 30 seconds. Timeout or interruption ends the wait while the workers continue.

A finished turn's full result (activity trace + response) is returned here and will not be re-delivered separately.
