Init ONLY on explicit request or complex multi-stage tracking, not routine fixes or call count. Init resets all; list each deliverable.
Same turn: `{"op":"init","items":["Parse","Save"]}` + parse; next: `{"op":"done","task":"Parse"}` + save. Skip start if active.
start/done/rm: exact latest title, not ID. Miss? Await view. Follow phases; append items or rm obsolete open tasks to keep progress.