One repo/call. `@@:open path` per file. Disjoint hunks match original. Headers at column 0.
```text
@@:open queue.ts
@@:find
  flush(1);
@@:rep
  flush(2);
@@:find
retrunValue
@@:repn
returnValue
```
Every `@@:find` needs an action. Copy old lines from read/user quote with indentation and unique context. `@@:rep`: replace one; `@@:repn`: all (bare identifier: whole words). `@@:before`/`@@:after`: insert beside unique find. Raw new lines. `…` row captures in find, replays in replacement.
Replacement: no rows deletes; one blank row sets blank. Trailing blanks after text ignored; include next line on both sides to keep them.
Escape literal header rows in either body with one extra leading `\`.
