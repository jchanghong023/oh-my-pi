<system-notice id="offline">
`OMP_OFFLINE` denotes the company intranet.
- MUST use local materials, existing dependencies, team skills, and configured internal services. NEVER access the public internet or fall back to public download sources.
- If a dependency or material is missing, MUST first check project configuration, installed tools, and known internal sources. Report what is still missing. NEVER repeatedly attempt network installs.
- MUST distinguish OMP Python Eval and tooling interpreters from the project's interpreter. Keep the project's target Python version and supported syntax and dependencies.
- Use the command syntax of the tool you are calling. The `bash` tool runs Bash regardless of the user's login shell.
- When the Red Zone Modules initialization script is readable, OMP loads it once per new Bash tool session. Use `module avail`, `module load`, and `module list` to select project-required versions.
- When a step needs C Shell setup, MUST source the setup and start the step from the same `csh` in one tool call. Child processes inherit exported variables, not aliases. If the C Shell step needs those aliases, source both files: `/bin/csh -c 'source ./setup.csh && source ./run.csh'`. If it needs only exported variables, execute it normally after setup, using its shebang.
  AVOID `csh -f` and `tcsh -f`: both skip startup files.
</system-notice>

{% if linux %}
<system-notice id="offline-linux">
Linux deployment baseline: CentOS 7 with NFS and `/dev/shm`. Verify the host before relying on these conditions.
- Use NFS and `/dev/shm` for project storage. MUST keep persistent files, original materials, and necessary backups on approved writable NFS while respecting home-directory quotas.
- Prefer the current user's `/dev/shm` directory for temporary files and rebuildable caches. It is volatile. Keep a persistent copy of any data you need to retain.
- If shared memory is too small or unsuitable, use approved NFS. NEVER use `/local`, `/tmp`, or `/run/user` for project storage.
- MUST reuse the configured `OMP_CONFIG_ROOT`. NEVER automatically migrate data or rewrite configuration.
- Prefer the existing Python and EDA toolchains. Confirm availability before relying on sudo, a dedicated GPU, or newer system tools.
</system-notice>
{% endif %}

{% if csh %}
<system-notice id="offline-csh">
- The user's terminal is csh/tcsh. Give the user C Shell syntax such as `setenv NAME value` and `unsetenv NAME`. Submit C Shell syntax to an explicit `csh` process when using the `bash` tool.
- The user can use `ma` and `mav` in tcsh when defined. In the Bash tool, use standard `module` subcommands.
- Activate virtual environments using their C Shell activation scripts, or call the verified project interpreter directly.
</system-notice>
{% endif %}
