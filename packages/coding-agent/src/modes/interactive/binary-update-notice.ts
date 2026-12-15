import * as fs from "node:fs/promises";
import { isCompanyOffline } from "@oh-my-pi/pi-utils/dirs";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import { isEnoent } from "@oh-my-pi/pi-utils/fs-error";

export function watchBinaryUpdate(signal: AbortSignal, warn: (message: string) => void): void {
	if (process.platform !== "linux" || !isCompanyOffline() || !isCompiledBinary() || signal.aborted) return;

	const publishedPath = process.execPath;
	let checking = false;
	const timer = setInterval(async () => {
		if (checking || signal.aborted) return;
		checking = true;
		try {
			// NFS may rename an unlinked executable to .nfs*. Compare identities, not names.
			const running = await fs.stat("/proc/self/exe", { bigint: true });
			if (signal.aborted) return;
			const published = await fs.stat(publishedPath, { bigint: true }).catch(error => {
				if (isEnoent(error)) return undefined;
				throw error;
			});
			if (signal.aborted || (published?.dev === running.dev && published.ino === running.ino)) return;
			if (!published?.isFile() || published.size === 0n || (published.mode & 0o111n) === 0n) {
				warn("⚠ OMP 程序文件暂不可用，请暂勿退出，等待更新完成。");
			} else {
				warn(
					"⚠ OMP 已更新，请尽快重启！\n  继续使用旧版本可能导致运行异常。\n  请等任务完成，在输入框为空时按 Ctrl+D 退出。\n  重启 omp 后，/resume 只能恢复已保存的会话。",
				);
			}
		} catch {
			// A failed metadata lookup does not establish that the executable changed.
		} finally {
			checking = false;
		}
	}, 5 * 60_000).unref();
	signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
