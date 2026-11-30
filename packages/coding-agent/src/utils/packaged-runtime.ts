import { isCompiledBinary } from "@oh-my-pi/pi-utils/env";

/**
 * True when this process runs from a packaged build rather than a checkout:
 * a `bun build --compile` standalone binary (`PI_COMPILED`) or the prebuilt
 * npm bundle (`PI_BUNDLED`). Build scripts define both flags as the string
 * `"true"`, but operators and tests also set `1`/other truthy values, so the
 * bundled flag is compared for truthiness like the other call sites.
 */
export function isPackagedBuild(): boolean {
	return isCompiledBinary() || Boolean(process.env.PI_BUNDLED);
}
