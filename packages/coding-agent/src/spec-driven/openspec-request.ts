export type OpenSpecRequest =
	| { action: "context" | "schemas" | "doctor" | "templates" }
	| { action: "init" }
	| { action: "new_change"; change: string; schema?: string }
	| { action: "list"; kind: "changes" | "specs" }
	| { action: "show"; kind: "change" | "spec"; id: string; overview?: boolean }
	| { action: "status"; change?: string }
	| { action: "instructions"; artifact: "create"; change?: never }
	| { action: "instructions"; artifact: string; change: string }
	| { action: "validate"; kind: "change" | "spec"; id?: string; strict?: boolean }
	| { action: "validate"; kind: "all"; id?: never; strict?: boolean }
	| { action: "archive"; change: string; preview?: boolean }
	| { action: "lifecycle"; hook: string }
	| { action: "artifact_path"; change: string; artifact: string; path: string };
