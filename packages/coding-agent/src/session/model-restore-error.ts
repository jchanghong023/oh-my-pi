/** Saved models were exhausted without permission to substitute another model. */
export class SessionModelRestoreError extends Error {
	constructor(
		modelSelector: string,
		reason?: string,
		readonly code: "model-unavailable" | "company-credentials-unavailable" = "model-unavailable",
	) {
		super(
			reason ? `Could not restore model ${modelSelector}: ${reason}` : `Could not restore model ${modelSelector}`,
		);
		this.name = "SessionModelRestoreError";
	}
}
