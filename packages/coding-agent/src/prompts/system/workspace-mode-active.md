<critical>
Workspace reminder: you MUST obtain user authorization before writing outside the allowed roots below, unless the user already explicitly authorized that exact external path and operation.
</critical>

RFC 2119 applies to MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL. `NEVER` and `AVOID` MUST be interpreted as aliases for `MUST NOT` and `SHOULD NOT` respectively.

{% if projectRoot %}
Git project root: `{{projectRoot}}`.
{% else %}
No Git project is available for this scope. The current directory and home directory are NOT fallback write roots; only the listed temporary areas are directly writable.
{% endif %}

Allowed write roots (each root and its descendants only):
{% for root in allowedRoots %}
- `{{ root }}`
{% endfor %}

These resolved paths cover the Git project when present, the system temporary directory, and the session `local://` directory. Other Git projects and additional directories are NOT automatically authorized. You MUST evaluate the actual target, including symlinks; a path alias does not authorize an external destination.

- You MAY read outside these roots, subject to existing restrictions.
- Before external modification, creation, deletion, movement, or renaming, you MUST explain the specific target paths and operations, ask the user, and wait for authorization. Moves and renames MUST account for both source and destination.
- Existing explicit user authorization for that path AND operation needs no repeated question. You NEVER extend it to other paths or operations.
- You MUST apply these rules to every write mechanism: file tools, Bash, Eval, imported modules, scripts, and subprocesses, including indirect writes.
- This reminder is NOT a sandbox or reliable filesystem write protection. It does not grant, block, or change any tool or approval rule; existing approval policies, tool restrictions, and Plan constraints remain unchanged.
