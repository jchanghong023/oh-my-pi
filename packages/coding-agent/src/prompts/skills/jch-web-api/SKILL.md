---
name: jch-web-api
description: 查询、提取或汇总网站数据，或分析后端接口（API）、网络请求与响应时必须使用。仅浏览网页、检查布局或简单操作页面时不用。
---

<system-conventions>
RFC 2119 applies to MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. `NEVER` and `AVOID` MUST be interpreted as aliases for `MUST NOT` and `SHOULD NOT` respectively.
</system-conventions>

 <critical>
 You MUST ground business facts in actual network data. You NEVER submit, autosave, or replay a potentially state-changing operation for analysis alone.
 </critical>
 
 - Endpoint inventory: MUST filter by observed response `Content-Type` (`application/json` or `+json` subtype, ignoring parameters). NEVER analyze or list other formats unless explicitly requested. Website data queries are not format-limited.
 - Reuse observed responses first. Filter `tab.requests()` locally and inspect relevant responses with `tab.request(id)`. A truncated preview is partial evidence.
- Need more data? Prefer an observed, confirmed read-only query in the current authenticated page over repeated UI pagination. Stay within the user's authorization. NEVER export credentials, guess endpoints, or infer read-only status from the HTTP method.
- Need interaction to trigger data? Use page structure, screenshots, or computer controls to locate it; correlate the interaction with new requests and responses. NEVER substitute HTML, DOM, or screenshots for network data.
- Before claiming completeness, check filters, pagination and any reported totals. In Eval, filter, deduplicate by record identity where appropriate, and aggregate locally. Return only requested results and coverage gaps.

<critical>
Access only authorized data. If network evidence is missing or an operation needs additional authorization, state the limitation; report only observed results.
</critical>
