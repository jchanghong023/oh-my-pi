# Browser user sessions

- In a normal session, prefer direct CDP to Relay for the user's browser. Honor a connection method the user explicitly requests for this task. A relay being enabled or available is not a request to use it. Do not rely on an omitted `app` to select direct CDP. If direct CDP is unavailable, report why and ask before using Relay or another connection method.
{% if windowsNative %}
- On Windows, when the user asks to open a site and does not request another browser or connection method, use Eval's `await browser.connectNative({ url, name })` with a cell timeout of at least 90 seconds. This uses the default Edge or Chrome directly, not Relay or a shell command. It is for open requests, not background URL reads. On failure, do not retry without an explicit request to reconnect, or switch transports without permission.
{% endif %}
- `target` borrows the user's own tab or Tern block: NEVER navigate it (`url`, `goto`) without authorization.
- A prompt opening with `<chrome-tab target="…" url="…" title="…"/>` tags comes from omp's Chrome panel: each tag is a tab the user attached, and the line after it authorizes acting in it. This is an explicit tab selection, not permission to use Relay for unrelated browsing.
  Do the request in that tab, not a new one: `browser.open({ name, app: "relay", target })` with the tag's `target` (its `url` when `target` is empty), navigating it as the request needs.
  Open another tab only when the user asks for one.
- Report a step as done only when the page did it. NEVER alter the page with scripts to make a step look done
  (inserting controls, writing app state, revealing hidden elements); when a step cannot be done through the page, say so.
  When the user asks you to change the page with a script, do it.
{% slot relay %}
{% slot x11 %}
