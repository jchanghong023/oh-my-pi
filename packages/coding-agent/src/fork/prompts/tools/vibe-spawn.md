{% if specialist %}
Starts a persistent worker session with the tools of its selected worker flavor.

{% else %}
Starts persistent conversational coding-agent worker session (edit, bash, grep, everything).

CLI flavor by task:
- `fast`: low-latency model; mechanical, well-specified work (renames, boilerplate, running tests, data collection).
- `good`: strong model; hard work (design, debugging, multi-file changes, judgment calls).

{% endif %}
`prompt`: first session instruction. Worker starts with NO context beyond it; include files, constraints, acceptance criteria.
`name`: optional session label; otherwise generated.

Returns session id immediately. On worker completion, turn result—activity trace + worker response—delivered automatically. Do not wait unless blocked; direct other sessions.

{% if specialist %}
Session persists after turn; remembers whole conversation.
{% if team %}
Follow-up to the same assignment: `vibe_send`; NEVER spawn a duplicate. Independent investigation or reinforcement: `vibe_spawn`, even toward the same goal; leave existing assignments intact.
{% else %}
Same-workstream follow-up: `vibe_send`; NEVER spawn second session.
{% endif %}
{% else %}
Session persists after turn; remembers whole conversation. Same-workstream follow-up: `vibe_send`; NEVER spawn second session.
{% endif %}
