import * as net from "node:net";

/**
 * Fork intranet bypass for the Windows system-proxy tier only, transcribed
 * from the corporate proxy-override list: company domains and CGNAT-style
 * ranges stay direct even when the per-user system proxy is enabled, because
 * the intranet is not reachable through the egress proxy. This list does NOT
 * gate `PI_PROXY` or env-var proxies — `NO_PROXY` stays their mechanism.
 *
 * Dotted labels (`.hisilicon.`) match within a name; other entries match
 * the domain itself and subdomains, with or without a leading dot.
 */
const COMPANY_DOMAINS = [
	"dev.huaweicloud.com",
	"dev.myhuaweicloud.com",
	".ai.smartcitysz.com",
	".athuawei.com",
	".hic.cloud",
	".hisilicon.",
	".hisilicon.cn",
	".huawei.cn",
	".huawei.com",
	".huaweimarine.com",
	".huaweimossel.",
	".huaweistatic.cn",
	".huaweistatic.com",
	".hw3static.cn",
	".hw3static.com",
	".hwht.",
	".hwtelcloud.com",
	".hwtrip.",
	".inhuawei.com",
	".pinjiantrip.com",
	".yinwang.com",
	".yw-beta.com",
	".yw-partners.com",
	"acm.chaspark.com",
	"cn-north-5-console.huaweicloud.com",
	"cn-north-5.myhuaweicloud.com",
	"cn-north-6.myhuaweicloud.com",
	"heds.huaweigsc.com",
	"irad.huaweigsc.com",
	"paper.chaspark.com",
	"papers.chaspark.com",
	"tool.chaspark.net",
	"csbjupyter.siye.console-his.huaweicloud.com",
	"his.chaspark.com",
	"wo-dr.dbankcloud.cn",
] as const;

// Literal IPv4 prefixes, including 7/8 and 172.32. outside RFC1918.
// Trailing stars are implicit (100.7*, 100.8*, 100.9*, and the duplicate 127.0.0.1*).
const IPV4_PREFIXES = [
	"7.",
	"10.",
	"100.10",
	"100.11",
	"100.120.",
	"100.121.",
	"100.122.",
	"100.123.",
	"100.124.",
	"100.125.",
	"100.126.",
	"100.64.",
	"100.65.",
	"100.66.",
	"100.67.",
	"100.68.",
	"100.69.",
	"100.7",
	"100.8",
	"100.9",
	"127.0.0.1",
	"172.16.",
	"172.17.",
	"172.18.",
	"172.19.",
	"172.20.",
	"172.21.",
	"172.22.",
	"172.23.",
	"172.24.",
	"172.25.",
	"172.26.",
	"172.27.",
	"172.28.",
	"172.29.",
	"172.30.",
	"172.31.",
	"172.32.",
] as const;
export function matchesForkSystemProxyBypass(hostname: string): boolean {
	const host = hostname
		.toLowerCase()
		.replace(/^\[|\]$/g, "")
		.replace(/\.$/, "");
	if (net.isIPv4(hostname)) return IPV4_PREFIXES.some(prefix => host.startsWith(prefix));
	if (/^wo-dr.*\.dbankcloud\.ru$/.test(host)) return true;
	for (const entry of COMPANY_DOMAINS) {
		if (entry.endsWith(".")) {
			if (host.includes(entry)) return true;
		} else if (entry.startsWith(".")) {
			const clean = entry.slice(1);
			if (host === clean || host.endsWith(entry)) return true;
		} else if (host === entry || host.endsWith(`.${entry}`)) {
			return true;
		}
	}
	return false;
}
