/** Run `fn` with `process.arch` reporting `arch` until its promise settles. */
export async function withArch<T>(arch: string, fn: () => T | Promise<T>): Promise<T> {
	const descriptor = Object.getOwnPropertyDescriptor(process, "arch");
	if (!descriptor) throw new Error("process.arch descriptor missing");
	Object.defineProperty(process, "arch", { ...descriptor, value: arch });
	try {
		return await fn();
	} finally {
		Object.defineProperty(process, "arch", descriptor);
	}
}
