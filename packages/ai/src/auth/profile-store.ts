import type { SqliteAuthCredentialStore } from "./sqlite-credential-store";
import type { AuthCredentialStore } from "./store";

// These ids resolve keys for web tools only. Search that uses a model-provider
// login (e.g. Google or Perplexity) still shares that login as a model credential.
const webToolCredentials: Record<string, true> = {
	brave: true,
	exa: true,
	firecrawl: true,
	jina: true,
	kagi: true,
	keenable: true,
	parallel: true,
	sofya: true,
	tavily: true,
	tinyfish: true,
};

/** Web-tool keys and managed MCP grants (URL-keyed and legacy) belong to the current profile. */
export function isProfileLocalCredential(provider: string): boolean {
	return (
		Object.hasOwn(webToolCredentials, provider) ||
		provider.startsWith("mcp_oauth:") ||
		provider.startsWith("mcp_oauth_")
	);
}

const CACHE_NAMESPACE = "shared:";
const cacheKey = (key: string) => `${CACHE_NAMESPACE}${key}`;

/** As in the broker's hybrid store, local rows use negative ids outside SQLite. */
function localRows<T extends { id: number }>(rows: T[]): T[] {
	for (const row of rows) row.id = -row.id;
	return rows;
}

export function profileCredentialStore(
	local: SqliteAuthCredentialStore,
	shared: SqliteAuthCredentialStore,
): AuthCredentialStore & Pick<SqliteAuthCredentialStore, "mergeAuthCredentials"> {
	const byId = (id: number) => (id < 0 ? local : shared);
	const byProvider = (provider: string) => (isProfileLocalCredential(provider) ? local : shared);
	return {
		close() {
			shared.close();
			local.close();
		},
		pollExternalChanges() {
			const changed = shared.pollExternalChanges();
			return local.pollExternalChanges() || changed;
		},
		acknowledgeLocalChanges() {
			shared.acknowledgeLocalChanges();
			local.acknowledgeLocalChanges();
		},
		unlockSealedCredentials: provider => byProvider(provider).unlockSealedCredentials(provider),
		hasSealedCredentials: provider => byProvider(provider).hasSealedCredentials(provider),
		listAuthCredentials(provider) {
			if (provider)
				return isProfileLocalCredential(provider)
					? localRows(local.listAuthCredentials(provider))
					: shared.listAuthCredentials(provider);
			const rows = shared.listAuthCredentials(undefined, key => !isProfileLocalCredential(key));
			for (const row of localRows(local.listAuthCredentials(undefined, isProfileLocalCredential))) rows.push(row);
			return rows;
		},
		async listDisabledCredentials(provider) {
			if (provider)
				return isProfileLocalCredential(provider)
					? localRows(await local.listDisabledCredentials(provider))
					: shared.listDisabledCredentials(provider);
			const rows = await shared.listDisabledCredentials(undefined, undefined, key => !isProfileLocalCredential(key));
			for (const row of localRows(
				await local.listDisabledCredentials(undefined, undefined, isProfileLocalCredential),
			))
				rows.push(row);
			return rows;
		},
		replaceAuthCredentials: (provider, items) =>
			isProfileLocalCredential(provider)
				? local.replaceAuthCredentials(provider, items).then(localRows)
				: shared.replaceAuthCredentials(provider, items),
		upsertAuthCredential: (provider, item) =>
			isProfileLocalCredential(provider)
				? local.upsertAuthCredential(provider, item).then(localRows)
				: shared.upsertAuthCredential(provider, item),
		mergeAuthCredentials: (provider, items) => byProvider(provider).mergeAuthCredentials(provider, items),
		deleteAuthCredentials: (provider, cause) => byProvider(provider).deleteAuthCredentials(provider, cause),
		updateAuthCredential: (id, item) => byId(id).updateAuthCredential(Math.abs(id), item),
		deleteAuthCredential: (id, cause) => byId(id).deleteAuthCredential(Math.abs(id), cause),
		tryDisableAuthCredentialIfMatches: (id, ...args) =>
			byId(id).tryDisableAuthCredentialIfMatches(Math.abs(id), ...args),
		tryUpdateAuthCredentialIfMatches: (id, ...args) =>
			byId(id).tryUpdateAuthCredentialIfMatches(Math.abs(id), ...args),
		tryAcquireCredentialRefreshLease: (id, ...args) =>
			byId(id).tryAcquireCredentialRefreshLease(Math.abs(id), ...args),
		getCredentialRefreshLeaseExpiresAt: id => byId(id).getCredentialRefreshLeaseExpiresAt(Math.abs(id)),
		releaseCredentialRefreshLease: (id, owner) => byId(id).releaseCredentialRefreshLease(Math.abs(id), owner),
		renewCredentialRefreshLease: (id, ...args) => byId(id).renewCredentialRefreshLease(Math.abs(id), ...args),
		getCredentialRefreshLeaseHolder: id => byId(id).getCredentialRefreshLeaseHolder(Math.abs(id)),
		handBackCredentialRefreshLease: (id, ...args) => byId(id).handBackCredentialRefreshLease(Math.abs(id), ...args),

		// In the profile database positive ids already refer to its old credentials.
		getCredentialBlock: (id, ...args) => local.getCredentialBlock(-id, ...args),
		getCredentialBlockScopes: (id, key) => local.getCredentialBlockScopes(-id, key),
		getCredentialBlockReconcileAfter: (id, ...args) => local.getCredentialBlockReconcileAfter(-id, ...args),
		upsertCredentialBlock: block => local.upsertCredentialBlock({ ...block, credentialId: -block.credentialId }),
		deleteCredentialBlock: (id, ...args) => local.deleteCredentialBlock(-id, ...args),
		deleteCredentialBlocks: id => local.deleteCredentialBlocks(-id),
		cleanExpiredCredentialBlocks: now => local.cleanExpiredCredentialBlocks(now),
		listCredentialBlocks(ids) {
			const blocks = local.listCredentialBlocks(ids.map(id => -id));
			for (const block of blocks) block.credentialId = -block.credentialId;
			return blocks;
		},
		getCache: (key, options) => local.getCache(cacheKey(key), options),
		setCache: (key, value, expires) => local.setCache(cacheKey(key), value, expires),
		deleteCachePrefix: (prefix, except) => local.deleteCachePrefix(cacheKey(prefix), except?.map(cacheKey)),
		listCacheKeys(prefix) {
			const keys = local.listCacheKeys(cacheKey(prefix));
			for (let i = 0; i < keys.length; i++) keys[i] = keys[i]!.slice(CACHE_NAMESPACE.length);
			return keys;
		},
		cleanExpiredCache: () => local.cleanExpiredCache(),
		recordUsageSnapshots: entries => local.recordUsageSnapshots(entries),
		listUsageHistory: query => local.listUsageHistory(query),
		recordClientUsage: report => local.recordClientUsage(report),
		getClientUsageSummary: since => local.getClientUsageSummary(since),
	};
}
