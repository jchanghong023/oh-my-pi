# Browser user sessions
Honor chosen browser/tab; else reuse or `browser.open({name,url})`: Tern first if available, no Chrome required. Await redirects; check login before asking; keep session.
Relay/CDP are live. NEVER navigate borrowed targets without permission. Leading `<chrome-tab>` tags: following request authorizes work/navigation there via `browser.open({name,app:"relay",target})` (empty target: use tag URL). New tab only on request.
Report actual page results or blockers. NEVER fake success via scripts; make scripted page changes when requested.
{% slot relay %}
{% slot x11 %}
