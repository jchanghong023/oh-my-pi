import * as path from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";

const SYSTEM_DIRECTORY_CHARS = 260;

/** The OS-reported system directory. Never fall back to environment variables or PATH. */
export function windowsSystemDirectory(): string {
	if (process.platform !== "win32") throw new Error("Windows system directory requested on a non-Windows host");
	const kernel32 = dlopen("kernel32.dll", {
		GetSystemDirectoryW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
	});
	try {
		const buffer = Buffer.alloc(SYSTEM_DIRECTORY_CHARS * 2);
		const length = kernel32.symbols.GetSystemDirectoryW(ptr(buffer), SYSTEM_DIRECTORY_CHARS);
		if (length === 0 || length >= SYSTEM_DIRECTORY_CHARS) {
			throw new Error("GetSystemDirectoryW failed");
		}
		return buffer.toString("utf16le", 0, length * 2);
	} finally {
		kernel32.close();
	}
}

/** Absolute path to a program shipped under the OS system directory. */
export function windowsSystemProgram(...system32Segments: string[]): string {
	return path.win32.join(windowsSystemDirectory(), ...system32Segments);
}
