# Where things stand

Use this when the user asks where things stand or what to do next. Call `openspec` before answering:

- `{"action":"list","kind":"changes"}` lists active changes if you need to identify one.
- `{"action":"status","change":"add-auth"}` shows what is ready, what remains, and the next steps for a named change. Use `{"action":"status"}` for all active changes.
- `{"action":"show","kind":"change","id":"add-auth"}` reads a change when you need its details. Use `{"action":"show","kind":"spec","id":"user-auth"}` for a main spec. Substitute the actual name or ID.
- For implementation progress, use `{"action":"instructions","artifact":"apply","change":"add-auth"}`.

Say where things stand and name the next step and its skill. If the user only asked for status or advice, offer the next step rather than starting it; if they already requested it, follow the matching workflow.
