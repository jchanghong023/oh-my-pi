Persistent cells. Reuse setup unless kernel lost; retry failed step only.
{% if js %}JS: `const xs = JSON.parse(await read('a.json'))` → next cell `print(xs.length)`.
{% endif %}print(x), log(msg), phase(title), env(key)
{% if py %}py: sync{% endif %}{% if py and js %}; {% endif %}{% if js %}js: await{% endif %} read(path), write(path,text), output(id), sh(cmd), wait(handles) (completion barrier).
{% if py %}%pip install installs into the kernel's Python interpreter{% if js %}; %environment applies to JS cells only{% endif %}.{% endif %}
await tool.<name>(args)
{% if toolNames %}Session tool names: {% for toolName in toolNames sep ", " %}{{ toolName }}{% endfor %}.{% endif %}
{% if inlineTopics %}
{% slot inlineTopics %}
{% else %}
Read first: help://eval/helpers{% if evalTools %} (@tool){% endif %}, help://eval/judge (completion){% for prelude in preludes %}, help://eval/{{ prelude.name }}{% if prelude.summary %} ({{ prelude.summary }}){% endif %}{% endfor %}
{% if firstCallPreludes %}
{% for firstCallPrelude in firstCallPreludes %}
{% if firstCallPrelude.summary %}{{ firstCallPrelude.summary }} {% endif %}Guide on first call: help://eval/{{ firstCallPrelude.name }}
{% endfor %}
{% endif %}
{% endif %}
{% if timedPromotion %}Long cells may background; backgrounding does not extend the deadline. {% endif %}A cell that reaches its deadline stops and loses kernel state; raise `timeout` for long work or pass `timeout: 0` to disable the deadline.
