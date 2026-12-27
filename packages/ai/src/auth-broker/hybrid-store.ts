/**
 * Broker-backed credential store that keeps logins the broker will not serve on
 * this machine.
 *
 * A broker can accept a login yet never hand it back, e.g. one whose version
 * pauses the provider; the login would vanish on the next snapshot. When an
 * upload comes back unserved, {@link HybridAuthCredentialStore} saves the login
 * in the local SQLite store (`agent.db`) instead and records the provider there,
 * so it keeps resolving locally across restarts. Providers marked `device-bound`
 * always use the machine's saved model logins, even when a broker is configured.
 *
 * ```ts
 * const store = new HybridAuthCredentialStore({
 * 	broker: remoteStore,
 * 	local: await SqliteAuthCredentialStore.open(getAgentDbPath()),
 * });
 * ```
 */
import { authProviders } from "@oh-my-pi/pi-catalog/compat/auth";
import { logger } from "@oh-my-pi/pi-utils";
import { isCompanyOffline } from "@oh-my-pi/pi-utils/dirs";
import type {
	AuthCredentialStore,
	CredentialRefreshLeaseFence,
	CredentialRefreshLeaseHolder,
	CredentialRefreshLeaseStore,
} from "../auth/store";
import type { SqliteAuthCredentialStore } from "../auth/sqlite-credential-store";
import type {
	AuthCredential,
	DisabledCredentialSummary,
	OAuthCredential,
	OAuthRefreshReason,
	StoredAuthCredential,
	StoredCredentialBlock,
} from "../auth/types";
import { refreshProviderOAuthToken } from "../registry/oauth";
import type { OAuthCredentials } from "../registry/oauth/types";
import type { Provider } from "../types";
import type { ClientUsageIdentity, ObservedUsageEntry, UsageReport } from "../usage";
import { AuthBrokerUnservedProviderError, type RemoteAuthCredentialStore } from "./remote-store";

/** Providers whose logins never reach the broker. */
const DEVICE_BOUND_PROVIDERS = authProviders()
	.filter(policy => policy.deviceBound)
	.map(policy => policy.id);

export interface HybridAuthCredentialStoreOptions {
	broker: RemoteAuthCredentialStore;
	local: SqliteAuthCredentialStore;
	/** Default profile's saved device-bound logins, when different from `local`. */
	shared?: SqliteAuthCredentialStore;
	applyPoolToLocal?: boolean;
}

/**
 * {@link AuthCredentialStore} over a broker store plus the local SQLite store,
 * split by provider. Device-bound providers use the default model login store;
 * fallback providers recorded in {@link SqliteAuthCredentialStore.listBrokerLocalProviders}
 * use the active profile's database. Broker rows for either group are hidden. Every
 * other provider goes to the broker exactly as with
 * {@link RemoteAuthCredentialStore}, until an upload for it comes back unserved
 * ({@link AuthBrokerUnservedProviderError}): then the login is saved locally and
 * the provider becomes local. Logging out of a local provider's last login
 * returns it to the broker for the next login.
 *
 * Broker ids are positive. Local ids encode the SQLite row id and its database.
 * Blocks for both SQLite databases stay in the active profile.
 *
 * Local providers use this machine's SQLite refresh leases. Broker-managed
 * credentials use the broker's own leases and usage reports; `AuthStorage` probes local
 * providers' usage on this machine ({@link HybridAuthCredentialStore.localUsageProviders}).
 */
export class HybridAuthCredentialStore implements AuthCredentialStore, CredentialRefreshLeaseStore {
	readonly #broker: RemoteAuthCredentialStore;
	readonly #local: SqliteAuthCredentialStore;
	readonly #shared: SqliteAuthCredentialStore | undefined;
	readonly #applyPoolToLocal: boolean;
	#routes: Set<string> | undefined;

	constructor(opts: HybridAuthCredentialStoreOptions) {
		this.#broker = opts.broker;
		this.#local = opts.local;
		this.#shared = opts.shared;
		this.#applyPoolToLocal = opts.applyPoolToLocal === true;
	}

	#byProvider(provider: string): SqliteAuthCredentialStore {
		return this.#shared && DEVICE_BOUND_PROVIDERS.includes(provider) ? this.#shared : this.#local;
	}

	#byId(id: number): SqliteAuthCredentialStore {
		return isSharedId(id) ? this.#shared! : this.#local;
	}

	#localRows<T extends { id: number }>(store: SqliteAuthCredentialStore, rows: T[]): T[] {
		const shared = store === this.#shared;
		for (const row of rows) row.id = hybridId(row.id, shared);
		return rows;
	}

	get #localProviders(): Set<string> {
		return (this.#routes ??= new Set([...DEVICE_BOUND_PROVIDERS, ...this.#local.listBrokerLocalProviders()]));
	}

	close(): void {
		this.#broker.close();
		this.#local.close();
		this.#shared?.close();
	}

	pollExternalChanges(): boolean {
		// Poll both: each probe also consumes the change it reports.
		const broker = this.#broker.pollExternalChanges();
		const local = this.#local.pollExternalChanges();
		const shared = this.#shared?.pollExternalChanges();
		// Another process may have kept a login locally; it records the provider before saving the row.
		if (local) this.#routes = undefined;
		return broker || local || shared === true;
	}

	acknowledgeLocalChanges(): void {
		this.#local.acknowledgeLocalChanges();
		this.#shared?.acknowledgeLocalChanges();
	}

	async unlockSealedCredentials(provider: string): Promise<void> {
		if (this.#localProviders.has(provider)) await this.#byProvider(provider).unlockSealedCredentials(provider);
	}

	hasSealedCredentials(provider: string): boolean {
		return this.#localProviders.has(provider) && this.#byProvider(provider).hasSealedCredentials(provider);
	}

	#visibleLocalCredentials(rows: StoredAuthCredential[]): StoredAuthCredential[] {
		return this.#applyPoolToLocal ? this.#broker.filterLocalCredentials(rows) : rows;
	}

	listAuthCredentials(provider?: string): StoredAuthCredential[] {
		if (provider !== undefined) {
			if (!this.#localProviders.has(provider)) return this.#broker.listAuthCredentials(provider);
			const store = this.#byProvider(provider);
			return this.#localRows(store, this.#visibleLocalCredentials(store.listAuthCredentials(provider)));
		}
		if (!this.#routes && !this.#shared) {
			const { providers, credentials } = this.#local.readBrokerLocalSnapshot(DEVICE_BOUND_PROVIDERS);
			this.#routes = providers;
			const rows = this.#broker.listAuthCredentials().filter(row => !providers.has(row.provider));
			for (const row of this.#visibleLocalCredentials(credentials)) rows.push(toHybridRow(row, false));
			return rows;
		}
		const rows = this.#broker.listAuthCredentials().filter(row => !this.#localProviders.has(row.provider));
		for (const local of this.#localProviders) {
			const store = this.#byProvider(local);
			for (const row of this.#visibleLocalCredentials(store.listAuthCredentials(local))) {
				rows.push(toHybridRow(row, store === this.#shared));
			}
		}
		return rows;
	}

	refreshSnapshot(): Promise<unknown> {
		return this.#broker.refreshSnapshot();
	}

	async listDisabledCredentials(provider?: string, signal?: AbortSignal): Promise<DisabledCredentialSummary[]> {
		if (provider !== undefined && this.#localProviders.has(provider)) {
			const store = this.#byProvider(provider);
			return this.#localRows(store, await store.listDisabledCredentials(provider));
		}
		const broker = await this.#broker.listDisabledCredentials(provider, signal);
		if (provider !== undefined) return broker;
		const summaries = broker.filter(summary => !this.#localProviders.has(summary.provider));
		for (const local of this.#localProviders) {
			const store = this.#byProvider(local);
			for (const summary of await store.listDisabledCredentials(local)) {
				summaries.push(toHybridRow(summary, store === this.#shared));
			}
		}
		return summaries;
	}

	updateAuthCredential(id: number, credential: AuthCredential): void {
		if (isLocalId(id)) this.#byId(id).updateAuthCredential(sqliteId(id), credential);
		else this.#broker.updateAuthCredential(id, credential);
	}

	async deleteAuthCredential(id: number, disabledCause: string): Promise<boolean> {
		if (!isLocalId(id)) return this.#broker.deleteAuthCredential(id, disabledCause);
		const store = this.#byId(id);
		const rowId = sqliteId(id);
		const provider =
			store === this.#local ? store.listAuthCredentials().find(row => row.id === rowId)?.provider : undefined;
		const deleted = await store.deleteAuthCredential(rowId, disabledCause);
		if (deleted && provider !== undefined) this.#returnToBrokerIfEmpty(provider);
		return deleted;
	}

	tryDisableAuthCredentialIfMatches(
		id: number,
		expectedData: string,
		disabledCause: string,
		lease?: CredentialRefreshLeaseFence,
	): boolean {
		return isLocalId(id)
			? this.#byId(id).tryDisableAuthCredentialIfMatches(sqliteId(id), expectedData, disabledCause, lease)
			: this.#broker.tryDisableAuthCredentialIfMatches(id, expectedData, disabledCause);
	}

	tryUpdateAuthCredentialIfMatches(
		id: number,
		expectedData: string,
		credential: AuthCredential,
		lease?: CredentialRefreshLeaseFence,
	): boolean {
		if (isLocalId(id)) {
			return this.#byId(id).tryUpdateAuthCredentialIfMatches(sqliteId(id), expectedData, credential, lease);
		}
		// The broker persists its own refreshes; mirror the row as AuthStorage does for a store without CAS.
		this.#broker.updateAuthCredential(id, credential);
		return true;
	}

	/** Broker-owned rows coordinate refreshes on the broker, not this machine. */
	supportsCredentialRefreshLease(credentialId: number): boolean {
		return isLocalId(credentialId);
	}

	/** Claim refresh ownership for a local row in SQLite. */
	tryAcquireCredentialRefreshLease(credentialId: number, owner: string, expiresAtMs: number): boolean {
		return this.#byId(credentialId).tryAcquireCredentialRefreshLease(sqliteId(credentialId), owner, expiresAtMs);
	}

	/** Read when a local row's refresh lease expires. */
	getCredentialRefreshLeaseExpiresAt(credentialId: number): number | undefined {
		return this.#byId(credentialId).getCredentialRefreshLeaseExpiresAt(sqliteId(credentialId));
	}

	/** Release refresh ownership for a local row. */
	releaseCredentialRefreshLease(credentialId: number, owner: string): void {
		this.#byId(credentialId).releaseCredentialRefreshLease(sqliteId(credentialId), owner);
	}

	/** Extend a local row's refresh lease without changing its owner. */
	renewCredentialRefreshLease(credentialId: number, owner: string, expiresAtMs: number): boolean {
		return this.#byId(credentialId).renewCredentialRefreshLease(sqliteId(credentialId), owner, expiresAtMs);
	}

	/** Read the last refresh lease holder for a local row, even if expired. */
	getCredentialRefreshLeaseHolder(credentialId: number): CredentialRefreshLeaseHolder | undefined {
		return this.#byId(credentialId).getCredentialRefreshLeaseHolder(sqliteId(credentialId));
	}

	/** Restore a local row's prior refresh lease after a failed takeover. */
	handBackCredentialRefreshLease(credentialId: number, owner: string, holder: CredentialRefreshLeaseHolder): boolean {
		return this.#byId(credentialId).handBackCredentialRefreshLease(sqliteId(credentialId), owner, holder);
	}

	replaceAuthCredentials(provider: string, credentials: AuthCredential[]): Promise<StoredAuthCredential[]> {
		return this.#saveLogin(provider, store => store.replaceAuthCredentials(provider, credentials));
	}

	upsertAuthCredential(provider: string, credential: AuthCredential): Promise<StoredAuthCredential[]> {
		return this.#saveLogin(provider, store => store.upsertAuthCredential(provider, credential));
	}

	/** Run a login write on the store `provider` lives in; a broker that will not serve it moves it to `agent.db`. */
	async #saveLogin(
		provider: string,
		write: (store: AuthCredentialStore) => Promise<StoredAuthCredential[]>,
	): Promise<StoredAuthCredential[]> {
		if (!this.#localProviders.has(provider)) {
			try {
				return await write(this.#broker);
			} catch (error) {
				if (!(error instanceof AuthBrokerUnservedProviderError)) throw error;
				this.#keepLocal(provider);
			}
		}
		const store = this.#byProvider(provider);
		return this.#localRows(store, await write(store));
	}

	async deleteAuthCredentials(provider: string, disabledCause: string): Promise<void> {
		if (!this.#localProviders.has(provider)) return this.#broker.deleteAuthCredentials(provider, disabledCause);
		await this.#byProvider(provider).deleteAuthCredentials(provider, disabledCause);
		this.#returnToBrokerIfEmpty(provider);
	}

	/** Route `provider` to `agent.db` from now on, in this process and (via the record) every later one. */
	#keepLocal(provider: string): void {
		logger.warn("Auth broker does not serve this provider's logins; keeping them in the local agent.db", {
			provider,
		});
		this.#local.markBrokerLocalProvider(provider);
		this.#localProviders.add(provider);
	}

	/** After a logout, send `provider`'s next login to the broker once no local login is left. */
	#returnToBrokerIfEmpty(provider: string): void {
		if (DEVICE_BOUND_PROVIDERS.includes(provider)) return;
		if (this.#local.listAuthCredentials(provider).length > 0) return;
		this.#local.unmarkBrokerLocalProvider(provider);
		this.#localProviders.delete(provider);
	}

	// Session pins and usage caches stay in the broker store's in-memory cache, as without local providers.
	getCache(key: string): string | null {
		return this.#broker.getCache(key);
	}

	setCache(key: string, value: string, expiresAtSec: number): void {
		this.#broker.setCache(key, value, expiresAtSec);
	}

	deleteCachePrefix(prefix: string, except?: readonly string[]): void {
		this.#broker.deleteCachePrefix(prefix, except);
	}

	listCacheKeys(prefix: string): string[] {
		return this.#broker.listCacheKeys(prefix);
	}

	cleanExpiredCache(): void {
		this.#broker.cleanExpiredCache();
	}

	getCredentialBlock(credentialId: number, providerKey: string, blockScope: string): number | undefined {
		return isLocalId(credentialId)
			? this.#local.getCredentialBlock(blockId(credentialId), providerKey, blockScope)
			: this.#broker.getCredentialBlock(credentialId, providerKey, blockScope);
	}

	getCredentialBlockScopes(credentialId: number, providerKey: string): ReadonlyMap<string, number> {
		return isLocalId(credentialId)
			? this.#local.getCredentialBlockScopes(blockId(credentialId), providerKey)
			: this.#broker.getCredentialBlockScopes(credentialId, providerKey);
	}

	getCredentialBlockReconcileAfter(credentialId: number, providerKey: string, blockScope: string): number | undefined {
		return isLocalId(credentialId)
			? this.#local.getCredentialBlockReconcileAfter(blockId(credentialId), providerKey, blockScope)
			: this.#broker.getCredentialBlockReconcileAfter(credentialId, providerKey, blockScope);
	}

	upsertCredentialBlock(block: StoredCredentialBlock): void {
		if (isLocalId(block.credentialId)) {
			this.#local.upsertCredentialBlock({ ...block, credentialId: blockId(block.credentialId) });
		} else this.#broker.upsertCredentialBlock(block);
	}

	deleteCredentialBlock(credentialId: number, providerKey: string, blockScope: string): void {
		if (isLocalId(credentialId)) this.#local.deleteCredentialBlock(blockId(credentialId), providerKey, blockScope);
		else this.#broker.deleteCredentialBlock(credentialId, providerKey, blockScope);
	}

	deleteCredentialBlocks(credentialId: number): void {
		if (isLocalId(credentialId)) this.#local.deleteCredentialBlocks(blockId(credentialId));
		else this.#broker.deleteCredentialBlocks(credentialId);
	}

	cleanExpiredCredentialBlocks(nowMs: number): void {
		this.#broker.cleanExpiredCredentialBlocks(nowMs);
		this.#local.cleanExpiredCredentialBlocks(nowMs);
	}

	listCredentialBlocks(credentialIds: readonly number[]): StoredCredentialBlock[] {
		const blocks = this.#broker.listCredentialBlocks(credentialIds.filter(id => !isLocalId(id)));
		const localIds = credentialIds.filter(isLocalId).map(blockId);
		if (localIds.length > 0) {
			for (const block of this.#local.listCredentialBlocks(localIds)) {
				block.credentialId = hybridId(Math.abs(block.credentialId), block.credentialId < 0);
				blocks.push(block);
			}
		}
		return blocks;
	}

	recordObservedUsage(entries: ObservedUsageEntry[], client?: ClientUsageIdentity): void {
		this.#broker.recordObservedUsage(entries, client);
	}

	invalidateUsageCache(provider?: string, signal?: AbortSignal): Promise<void> {
		return this.#broker.invalidateUsageCache(provider, signal);
	}

	/** Local rows mint in this process with their real refresh token; broker rows refresh on the broker. */
	refreshOAuthCredential(
		provider: Provider,
		credentialId: number,
		credential: OAuthCredential,
		signal?: AbortSignal,
		reason?: OAuthRefreshReason,
	): Promise<OAuthCredentials> {
		return isLocalId(credentialId)
			? refreshProviderOAuthToken(provider, credential, signal, reason)
			: this.#broker.refreshOAuthCredential(provider, credentialId, credential, signal, reason);
	}

	async prepareForRequest(credentialId: number, opts?: { signal?: AbortSignal }): Promise<boolean> {
		return isLocalId(credentialId) ? false : this.#broker.prepareForRequest(credentialId, opts);
	}

	localUsageProviders(): ReadonlySet<Provider> {
		return this.#localProviders;
	}

	async fetchUsageReports(signal?: AbortSignal, provider?: Provider): Promise<UsageReport[] | null> {
		if (provider !== undefined && this.#localProviders.has(provider)) return [];
		const reports = await this.#broker.fetchUsageReports(signal, provider);
		return reports && reports.filter(report => !this.#localProviders.has(report.provider));
	}

	async getUsageReport(
		provider: Provider,
		credential: OAuthCredential,
		signal?: AbortSignal,
	): Promise<UsageReport | null> {
		return this.#localProviders.has(provider) ? null : this.#broker.getUsageReport(provider, credential, signal);
	}

	knownUsageReport(provider: Provider, credential: OAuthCredential): UsageReport | null {
		return this.#localProviders.has(provider) ? null : this.#broker.knownUsageReport(provider, credential);
	}

	ingestUsageReport(provider: Provider, credential: OAuthCredential, report: UsageReport): boolean {
		return !this.#localProviders.has(provider) && this.#broker.ingestUsageReport(provider, credential, report);
	}

	async markCredentialSuspect(credentialId: number, opts?: { signal?: AbortSignal }): Promise<void> {
		// A broker refresh is a remote/public exchange the intranet forbids. A
		// local row has no broker copy to re-issue; callers re-read the store.
		if (isLocalId(credentialId) || isCompanyOffline()) return;
		await this.#broker.markCredentialSuspect(credentialId, opts);
	}
}

function isLocalId(id: number): boolean {
	return id < 0;
}

function hybridId(id: number, shared: boolean): number {
	return -(id * 2 + (shared ? 1 : 0));
}

function isSharedId(id: number): boolean {
	return id % 2 !== 0;
}

function sqliteId(id: number): number {
	return Math.floor(-id / 2);
}

/** Negative ids in a profile's block table refer to shared credential rows. */
function blockId(id: number): number {
	return isSharedId(id) ? -sqliteId(id) : sqliteId(id);
}

function toHybridRow<T extends { id: number }>(row: T, shared: boolean): T {
	row.id = hybridId(row.id, shared);
	return row;
}
