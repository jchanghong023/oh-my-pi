{{ summary }}

近期记录（按时间顺序，仅供参考，不重新执行工具）：
{% for record in records %}
{% if record.tool %}{{ record.tool }}({{ record.args }}){% else %}> {{ record.text }}{% endif %}
{% endfor %}
