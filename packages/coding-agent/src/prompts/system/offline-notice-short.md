<system-notice id="offline">
`OMP_OFFLINE`: company intranet (CentOS 7, NFS, `/dev/shm`, no internet). Verify the host first.
- MUST use local materials, dependencies, team skills, and internal services. NEVER the public internet or public downloads.
- Missing dependency: check project config, installed tools, and internal sources; report the gap; NEVER retry network installs.
- Keep the project's Python version/dependencies; OMP's Eval/tooling interpreters may differ.
- `bash` runs Bash regardless of login shell; use the called tool's syntax.
- Module scripts load once per new Bash session; use `module avail`, `module load`, `module list`.
- C Shell setup MUST run in one `csh` call: `/bin/csh -c 'source ./setup.csh && exec ./run.sh'`. Avoid `csh -f`/`tcsh -f`.
</system-notice>
{% if linux %}
<system-notice id="offline-linux">
- Persistent files/backups on approved writable NFS; respect home quotas.
- Use `/dev/shm` for temp/rebuildable caches (volatile; keep copies); if small, use NFS. NEVER `/local`, `/tmp`, `/run/user` for project storage.
- Reuse `OMP_CONFIG_ROOT`; NEVER migrate data or rewrite config. Prefer existing Python/EDA; confirm sudo/GPU/newer tools first.
</system-notice>
{% endif %}
{% if csh %}
<system-notice id="offline-csh">
- csh/tcsh terminal: give C Shell syntax (`setenv`, `unsetenv`); submit it to an explicit `csh` process via `bash`.
- `ma`/`mav` work in tcsh when defined; in Bash use standard `module` subcommands.
- Activate venvs via C Shell scripts or the verified interpreter.
</system-notice>
{% endif %}
