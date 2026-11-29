import type { OpenWikiVendor } from "./vendor-contract";

// `#openwiki-vendor` maps to the checkout entry or the published bundle; the
// exact literal lets Bun resolve and embed the fork in CLI builds, while SDK
// consumers load it lazily on first use.
export function loadOpenWikiVendor(): Promise<OpenWikiVendor> {
	const vendor: OpenWikiVendor = require("#openwiki-vendor");
	return Promise.resolve(vendor);
}
