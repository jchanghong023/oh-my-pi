import type { ToolSession } from "../../../tools/registry";

/** PI prompt-to-call-site index: [README.md](./README.md). */
/** Tool descriptions follow the launch mode, not the caller's role or depth. */
export function usePiToolPrompt(session: ToolSession | undefined): boolean {
	return session?.piMode === true;
}
