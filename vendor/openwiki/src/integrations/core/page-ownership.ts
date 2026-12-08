import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  tryAcquireFileLock,
  type FileLockHandle,
} from "@oh-my-pi/pi-utils/file-lock";
import { HostIntegrationError } from "./errors.js";

interface PageGrant {
  handle: FileLockHandle;
  owner: string;
  root: string;
  runId: string;
  jobId: string;
}

const grants = new Map<string, PageGrant>();
const GRANT_DOMAIN = "omp-openwiki-page-grant-v1";


const inFlightByOwner = new Map<string, number>();
const pendingOwnerReleases = new Set<string>();

/** Marks a page write as in flight so owner teardown can wait for it. */
export function beginPageWrite(owner: string): void {
  inFlightByOwner.set(owner, (inFlightByOwner.get(owner) ?? 0) + 1);
}

/** Settles one page write and applies any deferred owner teardown. */
export function endPageWrite(owner: string): void {
  const remaining = Math.max(0, (inFlightByOwner.get(owner) ?? 0) - 1);
  if (remaining === 0) {
    inFlightByOwner.delete(owner);
    if (pendingOwnerReleases.delete(owner)) releasePageGrantsForOwner(owner);
    return;
  }
  inFlightByOwner.set(owner, remaining);
}
/**
 * Claims one pending page for an activation author until submit or finish.
 *
 * The in-process map binds submissions to the author that actually wrote the
 * page; the OS lease prevents a second process from authoring the same job.
 */
export async function acquirePageGrant(
  root: string,
  runId: string,
  jobId: string,
  owner: string,
): Promise<void> {
  const key = grantKey(root, runId, jobId);
  const existing = grants.get(key);
  if (existing) {
    if (existing.owner !== owner) {
      throw new HostIntegrationError(
        "conflict",
        "This OpenWiki page job is owned by another activation.",
      );
    }
    return;
  }

  const handle = tryAcquireFileLock(grantLockTarget(key));
  if (!handle) {
    throw new HostIntegrationError(
      "conflict",
      "This OpenWiki page job is already being authored in another session.",
    );
  }
  grants.set(key, { handle, owner, root: path.resolve(root), runId, jobId });
}

/** Requires that the current activation owns this pending page job. */
export function assertPageGrant(
  root: string,
  runId: string,
  jobId: string,
  owner: string,
): void {
  const grant = grants.get(grantKey(root, runId, jobId));
  if (!grant || grant.owner !== owner) {
    throw new HostIntegrationError(
      "conflict",
      "Submit this OpenWiki page from the activation that wrote it.",
    );
  }
}


/**
 * Lets an unchanged existing page take ownership at submit time when no other
 * author holds the grant; a different author's grant remains authoritative.
 */
export async function authorizePageGrant(
  root: string,
  runId: string,
  jobId: string,
  owner: string,
  pageReadable: boolean,
): Promise<void> {
  const grant = grants.get(grantKey(root, runId, jobId));
  if (grant) {
    if (grant.owner !== owner) {
      throw new HostIntegrationError(
        "conflict",
        "Submit this OpenWiki page from the activation that wrote it.",
      );
    }
    return;
  }
  if (!pageReadable) {
    throw new HostIntegrationError(
      "invalid_state",
      "Write the assigned OpenWiki page before submitting it.",
    );
  }
  await acquirePageGrant(root, runId, jobId, owner);
}
/** Releases one page grant after a successful submit or an abandoned write. */
export function releasePageGrant(
  root: string,
  runId: string,
  jobId: string,
  owner?: string,
): void {
  const key = grantKey(root, runId, jobId);
  const grant = grants.get(key);
  if (!grant || (owner !== undefined && grant.owner !== owner)) return;
  grant.handle.release();
  grants.delete(key);
}

/** Releases every page grant held for one durable run. */
export function releaseRunGrants(root: string, runId: string): void {
  const canonical = path.resolve(root);
  for (const [key, grant] of [...grants]) {
    if (grant.root === canonical && grant.runId === runId) {
      grant.handle.release();
      grants.delete(key);
    }
  }
}


export function releasePageGrantsForOwner(authorId: string): void {
  if ((inFlightByOwner.get(authorId) ?? 0) > 0) {
    pendingOwnerReleases.add(authorId);
    return;
  }
  for (const [key, grant] of [...grants]) {
    if (grant.owner === authorId) {
      grant.handle.release();
      grants.delete(key);
    }
  }
}
function grantKey(root: string, runId: string, jobId: string): string {
  return createHash("sha256")
    .update(GRANT_DOMAIN)
    .update("\0")
    .update(path.resolve(root))
    .update("\0")
    .update(runId)
    .update("\0")
    .update(jobId)
    .digest("hex");
}

function grantLockTarget(key: string): string {
  return path.join(os.tmpdir(), `omp-openwiki-page-${key}`);
}
