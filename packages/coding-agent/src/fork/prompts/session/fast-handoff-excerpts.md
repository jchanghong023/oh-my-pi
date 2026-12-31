{{ summary }}

近期记录（按时间顺序，仅供参考，不重新执行工具）：
{% for record in records %}
{% if record.tool %}{{ record.tool }}({{ record.args }}){% else %}> {{ record.text }}{% endif %}
{% endfor %}

续办：以最新要求为准，先用交接后的工具结果，再从未完成处继续。勿从头盘点；需要复核时只查相关片段。
