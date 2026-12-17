---
name: jch-web-api
description: Answer website data questions from observed network requests and responses. Only for explicit user invocation.
disable-model-invocation: true
---

<system-conventions>
RFC 2119 applies to MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. `NEVER` and `AVOID` MUST be interpreted as aliases for `MUST NOT` and `SHOULD NOT` respectively.
</system-conventions>

<critical>
You MUST ground business facts in actual network data. You NEVER submit, autosave, or replay a potentially state-changing operation for analysis alone.
</critical>

- You SHOULD reuse observed responses first. Filter `tab.requests()` and process relevant records locally in Eval; return only needed data.
- Need more data? Prefer an observed, confirmed read-only interface within the user's authorization. Query in the current page's authenticated context; NEVER export credentials, guess endpoints, infer read-only status from the HTTP method, or repeat page operations unnecessarily.
- Need interaction to trigger data? Use page structure, screenshots, or computer controls to locate it; correlate the interaction with new requests and responses. NEVER substitute HTML, DOM, or screenshots for network data.
- Inspect the recorded request body with `tab.request(id, { postData: true })` when needed. Use `saveTo` for the full recorded response; process the file locally instead of loading it into model context.

<critical>
Access only authorized data. If network evidence is missing or an operation needs additional authorization, state the limitation; report only observed results.
</critical>
