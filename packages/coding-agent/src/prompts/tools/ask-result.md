{% if interrupted %}Ask interrupted by message. Answers the user gave before it:{% else %}{% if usedRecommendation %}No answer before the timeout. {{recommendationSource}} applied the form's explicit recommendation without a user submission:{% else %}{% if timedOut %}No answer before the timeout; submitted the form's current values:{% else %}User answers:{% endif %}{% endif %}{% endif %}
{{json}}
{% if notes %}
Option notes:
{% for note in notes %}
- {{ note.question }}: {{ note.option }} [{{ note.name }}{% if note.value is defined %}={{ note.value | tojson }}{% endif %}] — {{ note.text }}
{% endfor %}
{% endif %}
