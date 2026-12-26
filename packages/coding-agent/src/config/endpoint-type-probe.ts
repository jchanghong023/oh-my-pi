/**
 * Fingerprints the serving engine behind an untyped custom provider with GETs
 * only (never inference), using the `detect` rules compiled from
 * `rules/providers/<id>.kdl`.
 */
import {
	concludeEndpointProbe,
	type EndpointObservation,
	type EndpointObservations,
	type EndpointTypeDetection,
	endpointProbePlan,
} from "@oh-my-pi/pi-catalog/compat/endpoint-detection";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { withModelDiscoveryTimeout } from "./model-provider-discovery";

/** Per-GET budget: a reachable engine answers its listing in milliseconds; a slow host stays untyped. */
const ENDPOINT_PROBE_TIMEOUT_MS = 3_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_PROBE_REDIRECTS = 20;

/** Observe a GET and its same-origin redirects; an unreachable or blocked route is inconclusive. */
async function observe(
	fetch: FetchImpl,
	url: string,
	headers: Record<string, string>,
): Promise<EndpointObservation | undefined> {
	try {
		return await withModelDiscoveryTimeout(ENDPOINT_PROBE_TIMEOUT_MS, async signal => {
			let target = new URL(url);
			for (let redirects = 0; ; redirects++) {
				const response = await fetch(target, { headers, signal, redirect: "manual" });
				const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
				if (location) {
					void response.body?.cancel().catch(() => {});
					const next = new URL(location, target);
					// A provider can use arbitrary credential headers, not just Authorization.
					if (
						redirects >= MAX_PROBE_REDIRECTS ||
						next.origin !== target.origin ||
						next.protocol !== target.protocol ||
						next.username ||
						next.password
					) {
						return undefined;
					}
					target = next;
					continue;
				}
				const body = await response.text();
				const observed: Record<string, string> = {};
				response.headers.forEach((value, name) => {
					observed[name] = value;
				});
				return { status: response.status, headers: observed, body };
			}
		});
	} catch {
		return undefined;
	}
}

/**
 * Probe the endpoint at `baseUrl` with the provider's own request headers:
 * `{base}/models` first, then, only when that listing is not decisive, every
 * root route a rule reads, concurrently.
 *
 * @returns The detection to cache, or `undefined` when a transport failure
 * left the round inconclusive (retried on a later refresh).
 */
export async function probeEndpointType(
	fetch: FetchImpl,
	baseUrl: string,
	headers: Record<string, string>,
): Promise<EndpointTypeDetection | undefined> {
	const plan = endpointProbePlan(baseUrl);
	if (!plan) return undefined;
	const models = await observe(fetch, plan.models, headers);
	// An unreachable host answers no route either.
	if (!models) return undefined;
	const root: Record<string, EndpointObservation | undefined> = {};
	const observations: EndpointObservations = { models, root };
	const fromListing = concludeEndpointProbe(plan, observations);
	if (fromListing) return fromListing;
	const responses = await Promise.all(plan.root.map(probe => observe(fetch, probe.url, headers)));
	for (let index = 0; index < plan.root.length; index++) root[plan.root[index].path] = responses[index];
	return concludeEndpointProbe(plan, observations);
}
