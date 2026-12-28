---
name: jch-web-api
description: 盘点网站接口、分析浏览器请求与响应（包括离线 HAR 文件）、查询或汇总网站数据时，先读取本技能再分析。单纯浏览、检查布局或简单操作时不用。
---

<system-conventions>
RFC 2119 applies to MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. `NEVER` and `AVOID` MUST be interpreted as aliases for `MUST NOT` and `SHOULD NOT` respectively.
</system-conventions>

<critical>
You MUST ground business facts in actual network data. You NEVER submit, autosave, or replay a potentially state-changing operation for analysis alone.
</critical>

- Endpoint inventory: MUST default to JSON and JSONP. Use response media types and observed callback parameters to shortlist traffic; confirm formats from the response body. Include other formats only when explicitly requested. Website data queries are not format-limited.
- JSONP: extract the callback's JSON argument without executing the response. Label JSONP separately from plain JSON. If the body is missing or truncated, report the format as unconfirmed unless the available evidence establishes it.
- Check capture coverage for relevant requests and bodies. Missing key evidence? Rerun the read-only observation in a browser with adequate capture if permitted. Report gaps as not observed, never as absent.
- Reuse observed responses first. Filter `tab.requests()` locally and inspect relevant responses with `tab.request(id)`. A truncated preview is partial evidence.
- Need more data? Prefer an observed, confirmed read-only query in the current authenticated page over repeated UI pagination. Stay within the user's authorization. NEVER export credentials, guess endpoints, or infer read-only status from the HTTP method.
- Need interaction to trigger data? Use page structure, screenshots, or computer controls to locate it. Separate capture by action (open, type, submit a query, paginate); report which action triggered each request and what the response contained when verified.
- Infer endpoint purpose only from observed evidence. Mark unverified purposes as unknown; NEVER infer them from endpoint names alone or substitute page HTML, DOM, or screenshots for network evidence.
- Before claiming completeness, check filters, pagination and any reported totals. In Eval, filter, deduplicate by record identity where appropriate, and aggregate locally. Return only requested results and coverage gaps.

<critical>
Access only authorized data. If network evidence is missing or an operation needs additional authorization, state the limitation; report only observed results.
</critical>
