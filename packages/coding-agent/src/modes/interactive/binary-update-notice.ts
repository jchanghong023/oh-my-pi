import * as fs from "node:fs/promises";
import { CString, dlopen, FFIType } from "bun:ffi";
import { isCompanyOffline } from "@oh-my-pi/pi-utils/dirs";
import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";
import { isEnoent, isEnotdir } from "@oh-my-pi/pi-utils/fs-error";

function linuxPublishedPath(launchDir: string): string {
	// Linux saves the path passed to exec even when argv[0] is a bare command
	// and process.execPath points through a symlink to the versioned binary.
	try {
		const libc = dlopen("libc.so.6", { getauxval: { args: [FFIType.u64], returns: FFIType.ptr } });
		try {
			const execfn = libc.symbols.getauxval(31n); // AT_EXECFN
			if (execfn) {
				const entry = new CString(execfn).toString();
				// Let the kernel traverse symlink/.. rather than normalizing it away.
				return entry.startsWith("/") ? entry : `${launchDir}/${entry}`;
			}
		} finally {
			libc.close();
		}
	} catch {
		// Keep watching the executable itself if libc cannot provide its entry path.
	}
	return process.execPath;
}

export function watchBinaryUpdate(signal: AbortSignal, warn: (message: string) => void): void {
	if (process.platform !== "linux" || !isCompanyOffline() || !isCompiledBinary() || signal.aborted) return;

	// OMP can change directories on resume; the shell's PWD still names the
	// launch directory for a relative executable or PATH entry.
	const shellCwd = process.env.PWD;
	const launchDir = shellCwd?.startsWith("/") ? shellCwd : process.cwd();
	let publishedPath: string | undefined;
	let checking = false;
	const timer = setInterval(async () => {
		if (checking || signal.aborted) return;
		checking = true;
		try {
			// NFS may rename an unlinked executable to .nfs*. Compare identities, not names.
			const running = await fs.stat("/proc/self/exe", { bigint: true });
			if (signal.aborted) return;
			publishedPath ??= linuxPublishedPath(launchDir);
			const published = await fs.stat(publishedPath, { bigint: true }).catch(error => {
				if (isEnoent(error) || isEnotdir(error)) return undefined;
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
