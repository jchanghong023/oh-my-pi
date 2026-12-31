{% if agents %}
{% if batchEnabled %}ONE call: context + ALL tasks[] (+ wake). {% endif %}{% if defaultAgent %}Default requested? Omit `agent` even for research. {% endif %}No parent chat. Give scope, goal, constraints, acceptance. One writer/file.
{% if batchEnabled %}{"context":"Report gaps","wake":"all","tasks":[{% endif %}{"name":"CheckCli",{% if not defaultAgent %}"agent":"{{agents[0].name}}",{% endif %}{% if steps %}"steps":["Check CLI","Report gaps"]{% else %}"task":"Check CLI"{% endif %},"solutionSpace":"open"}{% if batchEnabled %},{"name":"CheckSdk",{% if not defaultAgent %}"agent":"{{agents[0].name}}",{% endif %}{% if steps %}"steps":["Check SDK","Report gaps"]{% else %}"task":"Check SDK"{% endif %},"solutionSpace":"open"}]}{% endif %}
{% if steps %}Steps sequential; only final result returned.
{% endif %}solutionSpace: uncertainty, not workload or peers. name by scope: CamelCase <=32.
Async IDs.{% if batchEnabled %} wake: each (default), all (brief batch); item overrides.{% endif %} Await results. Reuse findings; verify changes once.
{% if isolationEnabled %}isolated: worktree; changes {% if applyIsolatedChanges %}apply on success{% else %}retained separately{% endif %}.
{% endif %}{% if structured %}outputSchema overrides agent schema; schemaMode defaults to {% if strictSchemaDefault %}strict{% else %}permissive{% endif %}.
{% endif %}{% if effortEnabled %}effort by uncertainty.
{% endif %}{% if perCallModelEnabled %}Unless marked omit, optional model: exact provider/model-id[@upstream][:level] only; NEVER substitute. Approved: agent's configured model{% if not perCallModelAdvertisement.parentModelWithheld %}, your model{% endif %}{% for role in perCallModelAdvertisement.roles %}, {{role.patterns | join(", ")}}{% endfor %}.
{% if perCallModelAdvertisement.allowlist %}Also MUST match {{perCallModelAdvertisement.allowlist | join(", ")}}.
{% endif %}
{% endif %}{% if hasModelMentions %}m<N>: only when user names that model.
{% endif %}Defaults: first usable model (`>`), else yours. Pinned: fail instead.
Agents{% if batchEnabled %} per item{% endif %}{% if defaultAgent %} (default {{defaultAgent}}){% else %} (required){% endif %}; respect user choice, else most specific:
{% for agent in agents %}{{agent.name}}{% if agent.models %} ({% if agent.modelRole %}{{agent.modelRole}}={% endif %}{{agent.models | join(" > ")}}{% if agent.pinned %}; pinned{% endif %}){% endif %}{% if agent.omitModel %} MUST omit `model`{% endif %}{% if agent.blocking %} (inline){% endif %}{% if agent.readOnly %} (read-only){% endif %}{% if agent.tools %} [{{agent.tools | join(",")}}]{% endif %}{% if agent.structured %} (STRUCTURED; schema result){% endif %}: {{agent.description}}
{% endfor %}{% else %}No agents available.
{% endif %}