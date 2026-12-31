Exact word, recursive, exclude tests: `{"pattern":"\\bfetchUser\\b","path":"src/**/*.ts;!**/*.test.ts"}`. Keep scope on EVERY call. Report file:line.
Rust regex then PCRE2; `\n` spans lines. `path`: file (`a.ts:5-20`)/dir/glob/URL; separate with `;`, exclude with `!glob`.
Defaults: `.`, case-sensitive, gitignore on. `skip` paginates by matching files, not lines.