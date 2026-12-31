import type { ToolSession } from "../../../tools/registry";

/** Tool descriptions follow the launch mode, not the caller's role or depth. */
export function usePiToolPrompt(session: ToolSession | undefined): boolean {
	return session?.piMode === true;
}
