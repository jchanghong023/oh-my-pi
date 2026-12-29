import { isCompanyOffline } from "@oh-my-pi/pi-utils/dirs";
import * as logger from "@oh-my-pi/pi-utils/logger";
import type { SessionManager } from "../../session/session-manager";

export function withAcpSessionLog<T>(manager: SessionManager, work: () => T): T {
	return logger.withContext(
		{
			get sessionId() {
				return manager.getSessionId();
			},
		},
		() =>
			isCompanyOffline()
				? logger.withRuntimeLogSessionFile(() => manager.getCustomRuntimeLogSessionFile(), work)
				: work(),
	);
}
