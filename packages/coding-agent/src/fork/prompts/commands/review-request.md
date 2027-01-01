## Code Review Request

### Mode

{{mode}}
{% if repository %}

### Repository

`{{repository}}` — MUST pass this root to every reviewer. Reviewers MUST run version-control commands there and resolve `read` paths against it.
{% endif %}

### Changed Files ({{ files | length }} files, +{{totalAdded}}/-{{totalRemoved}} lines)

{% if files %}
{% if prDiffUrl %}
Index is the file's 1-based position in the full PR diff; excluded files leave gaps. Assign each file with its exact Diff URL below.

|Index|File|+/-|Type|Diff URL|
|---|---|---|---|---|
{% for file in files %}
|{{ file.diffIndex }}|{{ file.path }}|+{{ file.linesAdded }}/-{{ file.linesRemoved }}|{{ file.ext }}|`{{ file.diffUrl }}`|
{% endfor %}
{% else %}
|File|+/-|Type|
|---|---|---|
{% for file in files %}
|{% if localReview and file.oldPath %}{{ file.oldPath }} → {% endif %}{{ file.path }}|+{{ file.linesAdded }}/-{{ file.linesRemoved }}|{{ file.ext }}{% if file.untracked %} (untracked){% endif %}|
{% endfor %}
{% endif %}
{% else %}
_No files to review._
{% endif %}

{% if excluded %}
### Excluded Files ({{ excluded | length }})

{% for excluded_file in excluded %}
- `{{ excluded_file.path }}` (+{{ excluded_file.linesAdded }}/-{{ excluded_file.linesRemoved }}) — {{ excluded_file.reason }}
{% endfor %}
{% endif %}

### Distribution Guidelines

Use the `task` tool with a `tasks` array. Set `agent: "reviewer"` inside every `tasks[]` item (`tasks[].agent`), never at the top level or omitted.
{% if agentCount == 1 %}Create exactly **1 reviewer task**.{% else %}Spawn **{{agentCount}} reviewer agents** in parallel.{% endif %}
{% if multiAgent %}
Group files by locality, e.g.:
- Same directory/module → same agent
- Related functionality → same agent
- Tests with their implementation files → same agent
{% endif %}

### Reviewer Instructions

Reviewer MUST:
1. Focus ONLY on assigned files
{% if localReview %}
2. {% if not repository %}The session cwd is the repository root. {% endif %}Pass both paths of each rename (old → new) together in `<paths>`.
{% if localReview == "base-branch" %}
   Run with the two refs in Mode, in order:
   ```sh
   git diff -M <base>...<head> -- <paths>
   ```
{% elif localReview == "commit" %}
   Run `git show -m --first-parent -M <commit> -- <paths>` using the commit in Mode.
{% else %}
{% if hasUntracked %}
   Untracked: MUST `read` each assigned workspace file as an addition. NEVER stage files. Use Git diffs only for tracked entries.
{% endif %}
   Git: run `git diff -M HEAD -- <paths>` for net changes. Only for an unborn branch, run both `git diff -M --cached -- <paths>` and `git diff -M -- <paths>`.
   JJ: run `jj --ignore-working-copy diff --git -- <paths>`.
{% endif %}
{% else %}
2. {% if skipDiff %}{% if prDiffUrl %}MUST read assigned PR file diffs using the exact Diff URL in the Changed Files table or `{{prDiffUrl}}/all{{prDiffQuery}}`; NEVER use local `git diff`/`git show` for PR diff content{% elif diffInstruction %}{{diffInstruction}}{% else %}MUST run `git diff`/`git show` for assigned files{% endif %}{% else %}MUST use diff hunks below (NEVER re-run git diff){% endif %}
{% endif %}
3. {% if suppliedPatch %}NEVER read local workspace files for file context; the supplied diff may not match the checkout{% else %}{% if prDiffUrl %}NEVER read local workspace files for PR file context; use the fetched PR diff, the exact Diff URL in the Changed Files table, or `{{prDiffUrl}}/all{{prDiffQuery}}` only{% else %}{% if contextInstruction %}{{contextInstruction}}{% else %}MAY read full file context as needed via `read`{% endif %}{% endif %}{% endif %}
4. Use incremental `yield` sections for findings and verdict fields; do NOT call a separate finding tool

{% if linesPerFile %}
### Diff Previews

_Full diff too large ({{ files | length }} files). Showing first ~{{linesPerFile}} lines per file._

{% for file in files %}
#### {{ file.path }}

{{ file.hunksPreview | trim | fence("diff") }}

{% endfor %}
{% elif rawDiff %}
### Diff

<diff>
{{rawDiff}}
</diff>
{% endif %}

{% if additionalInstructions %}
### Additional Instructions

{{additionalInstructions}}
{% endif %}
