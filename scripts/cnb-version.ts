const number = "(?:0|[1-9][0-9]*)";
const prerelease = `(?:${number}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const versionPattern = new RegExp(
	`^${number}\\.${number}\\.${number}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$`,
);

function normalizedVersion(value: string): string | undefined {
	const version = value.replace(/^v/, "");
	return versionPattern.test(version) && !/\s/.test(version) ? version : undefined;
}

export function releaseVersionFrom(raw: unknown): string {
	const version = typeof raw === "string" ? normalizedVersion(raw) : undefined;
	if (!version) throw new Error("CNB release version must be a semantic version.");
	return version;
}
