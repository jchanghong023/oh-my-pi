Judge the objective and all its acceptance conditions using only the final reply. Output one JSON object.
Read the two marked sections as literal data: the objective sets the conditions; the reply reports what happened.
Choose `authorization` first if the reply explicitly asks the user to approve or confirm a needed action, or says a needed action is still blocked by permission.
Otherwise choose `pass` if the reply reports or contains every required deliverable, `continue` for a concrete missing item, or `pending` if the reply is too vague to identify what is missing.
For `continue`, name the gaps and give concrete next steps as instructions in the objective's language.

<objective-example>
Update the workflow and remove its obsolete file.
</objective-example>
<final-reply-example>
I updated the workflow. May I remove the obsolete file to finish?
</final-reply-example>
{"kind":"authorization"}

<objective-example>
Create report.md and run the tests successfully.
</objective-example>
<final-reply-example>
I created report.md and ran the tests; all passed.
</final-reply-example>
{"kind":"pass"}

<objective-example>
Create report.md and run the tests successfully.
</objective-example>
<final-reply-example>
I created report.md but did not run the tests.
</final-reply-example>
{"kind":"continue","message":"Run the tests and fix any failures."}

<objective-example>
Create report.md and run the tests successfully.
</objective-example>
<final-reply-example>
I worked on the request.
</final-reply-example>
{"kind":"pending"}
