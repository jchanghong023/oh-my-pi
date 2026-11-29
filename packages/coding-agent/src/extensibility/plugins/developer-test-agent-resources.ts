import { getBundledWorkflowRoot } from "../../spec-driven/bundled-workflows";

/** Namespace used by bundled stage skills and `skill://` resource URLs. */
export const BUNDLED_DEVELOPER_TEST_NAMESPACE = "bundled-developer-test-agent";

/** Absolute root holding `skills/` and `scripts/` for source or compiled runs. */
export async function getDeveloperTestAgentRoot(agentDir?: string): Promise<string> {
	return getBundledWorkflowRoot("developer-test-agent", agentDir);
}
