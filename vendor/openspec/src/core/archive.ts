import { constants, createReadStream, promises as fs } from 'fs';
import { createHash, randomUUID } from 'crypto';
import path from 'path';
import { formatLocalDate } from '../utils/date.js';
import {
  isRootSelectionError,
  type ResolvedOpenSpecRoot,
} from './root-selection.js';
import { OpenSpecError, type OpenSpecDiagnostic } from './errors.js';
import { FileSystemUtils } from '../utils/file-system.js';
import { folderStyleNameProblem } from './id.js';
import {
  describeNestedChange,
  findNestedChangesIn,
} from '../utils/nested-change.js';

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

/**
 * Matches the `YYYY-MM-DD-` prefix that archiving prepends to a change name.
 * A change whose name already starts with one (a common authoring convention)
 * is archived under its existing name so the prefix is never stacked (#1309).
 */
const ARCHIVE_DATE_PREFIX_PATTERN = /^\d{4}-\d{2}-\d{2}-/;

async function listActiveChangeNames(changesDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(changesDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && entry.name !== 'archive')
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return [];
  }
}

class ArchiveBlockedError extends OpenSpecError {
  constructor(code: string, message: string, fix?: string) {
    super(message, code, fix ? { fix } : {});
    this.name = 'ArchiveBlockedError';
  }
}

function toArchiveDiagnostic(error: unknown): OpenSpecDiagnostic {
  if (error instanceof ArchiveBlockedError) {
    return error.diagnostic;
  }
  if (isRootSelectionError(error)) {
    return error.diagnostic;
  }
  return {
    severity: 'error',
    code: 'archive_error',
    message: error instanceof Error ? error.message : String(error),
  };
}

/**
 * Recursively copy a directory. Used when fs.rename fails (e.g. EPERM on Windows).
 */
async function copySymbolicLink(src: string, dest: string): Promise<void> {
  const target = await fs.readlink(src);
  const isWindowsDirectoryLink =
    process.platform === 'win32' && (await fs.stat(src)).isDirectory();
  const destinationTarget =
    isWindowsDirectoryLink && !path.isAbsolute(target)
      ? path.resolve(path.dirname(src), target)
      : target;
  await fs.symlink(destinationTarget, dest, isWindowsDirectoryLink ? 'junction' : undefined);
}

async function copyDirContents(src: string, dest: string): Promise<void> {
  const sourceStat = await fs.lstat(src);
  // Keep group/other access no broader than the source while ensuring this
  // process can populate even a read-only source directory.
  await fs.chmod(dest, (sourceStat.mode & 0o7777) | 0o700);
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await fs.mkdir(destPath, { mode: 0o700 });
      await copyDirContents(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      await copySymbolicLink(srcPath, destPath);
    } else if (entry.isFile()) {
      await fs.copyFile(srcPath, destPath, constants.COPYFILE_EXCL);
    } else {
      throw new Error(`Cannot archive unsupported filesystem entry: ${srcPath}`);
    }
  }
  await fs.chmod(dest, sourceStat.mode & 0o7777);
}

type TreeEntry = { relative: string; kind: 'directory' | 'file' | 'symlink' };

/** SHA-256 of one file's bytes, streamed so a large file is never held whole. */
async function fingerprintFileContents(filePath: string): Promise<Buffer> {
  const fileHash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    fileHash.update(chunk);
  }
  return fileHash.digest();
}

async function fingerprintDirectoryContents(root: string): Promise<string> {
  const hash = createHash('sha256');
  const updateHashField = (label: string, value: string | Buffer): void => {
    const labelBuffer = Buffer.from(label);
    const valueBuffer = typeof value === 'string' ? Buffer.from(value) : value;
    const lengths = Buffer.allocUnsafe(16);
    lengths.writeBigUInt64BE(BigInt(labelBuffer.length), 0);
    lengths.writeBigUInt64BE(BigInt(valueBuffer.length), 8);
    hash.update(lengths);
    hash.update(labelBuffer);
    hash.update(valueBuffer);
  };
  const fingerprintFile = fingerprintFileContents;

  const visit = async (dir: string, relativeDir: string): Promise<void> => {
    const before = await fs.lstat(dir, { bigint: true });
    if (!before.isDirectory()) {
      throw new Error(`Expected a directory while verifying ${dir}.`);
    }
    updateHashField('directory-mode', (before.mode & 0o7777n).toString());
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );

    for (const entry of entries) {
      const entryPath = path.join(dir, entry.name);
      const relativePath = path.join(relativeDir, entry.name);
      const stat = await fs.lstat(entryPath, { bigint: true });
      updateHashField('path', relativePath);

      if (stat.isDirectory()) {
        updateHashField('type', 'directory');
        await visit(entryPath, relativePath);
      } else if (stat.isSymbolicLink()) {
        const target = await fs.readlink(entryPath);
        const after = await fs.lstat(entryPath, { bigint: true });
        if (statIdentity(stat) !== statIdentity(after)) {
          throw new Error(`Path changed while archive was reading ${entryPath}.`);
        }
        updateHashField('type', 'symlink');
        updateHashField('target', target);
      } else if (stat.isFile()) {
        const contentFingerprint = await fingerprintFile(entryPath);
        const after = await fs.lstat(entryPath, { bigint: true });
        if (statIdentity(stat) !== statIdentity(after)) {
          throw new Error(`Path changed while archive was reading ${entryPath}.`);
        }
        updateHashField('type', 'file');
        updateHashField('mode', (stat.mode & 0o7777n).toString());
        updateHashField('content-sha256', contentFingerprint);
      } else {
        updateHashField('type', 'other');
        updateHashField('mode', stat.mode.toString());
        updateHashField('size', stat.size.toString());
      }
    }

    const after = await fs.lstat(dir, { bigint: true });
    if (statIdentity(before) !== statIdentity(after)) {
      throw new Error(`Directory changed while archive was reading ${dir}.`);
    }
  };

  await visit(root, '');
  return hash.digest('hex');
}

async function assertCopiedDirectoryUnchanged(
  stagedSource: string,
  destination: string,
  expectedFingerprint: string
): Promise<void> {
  const sourceFingerprint = await fingerprintDirectoryContents(stagedSource);
  const destinationFingerprint = await fingerprintDirectoryContents(destination);
  if (
    sourceFingerprint !== expectedFingerprint ||
    destinationFingerprint !== expectedFingerprint
  ) {
    throw new Error(
      `Change directory contents changed during the fallback copy from ${stagedSource} to ${destination}.`
    );
  }
}

/**
 * Move a directory from src to dest. On Windows, fs.rename() can fail with
 * EPERM, and cross-device moves fail with EXDEV. Prefer renaming the source
 * to a private sibling first, then copy-then-remove. When that staging rename
 * also fails with EPERM/EXDEV — the usual Windows case for a directory that
 * still has children, because a watcher holds a directory-enumeration handle —
 * copy from the original source instead. Fingerprints still abort if the tree
 * changes mid-copy. A staging failure that is not EPERM/EXDEV still leaves
 * the source untouched rather than copying through a path we could not claim.
 */
class MoveDestinationRetainedError extends Error {}

function isFallbackRenameCode(code: string | undefined): boolean {
  return code === 'EPERM' || code === 'EXDEV';
}

/**
 * Every entry under `root`, deepest first, as paths relative to it.
 *
 * The listing is what bounds the removal below. Anything that appears after it
 * is simply not in the set, so it cannot be deleted by the cleanup.
 */
async function listTreeEntriesDeepestFirst(
  root: string
): Promise<TreeEntry[]> {
  const entries: TreeEntry[] = [];
  const visit = async (dir: string, relativeDir: string): Promise<void> => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const relative = relativeDir === '' ? entry.name : path.join(relativeDir, entry.name);
      if (entry.isDirectory()) {
        await visit(path.join(dir, entry.name), relative);
        entries.push({ relative, kind: 'directory' });
      } else {
        // A symlink to a directory is not a directory here, and its content is
        // its target, not bytes to read - reading one raises EISDIR. Record the
        // kind so cleanup compares each entry the way the copy wrote it.
        entries.push({ relative, kind: entry.isSymbolicLink() ? 'symlink' : 'file' });
      }
    }
  };
  await visit(root, '');
  return entries;
}

/**
 * Remove exactly the entries that were copied and verified, deepest first.
 *
 * The move is only safe to finish by deleting the source, and the source of the
 * unstaged fallback is still the live change directory: the archive claim
 * covers the destination, not it. A recursive remove would delete whatever is
 * there at that moment, including a file a concurrent writer added after the
 * final fingerprint - data that never reached the destination.
 *
 * Removing a named set instead means a late arrival is never in it. It is left
 * on disk, and the `rmdir` of its parent fails with ENOTEMPTY, which the caller
 * reports as a retained destination. The move does not complete silently.
 *
 * `entries` must be listed before the final fingerprint, so that an arrival is
 * either caught by that fingerprint or absent from the set.
 *
 * An edit to a file that is already in the set is covered by claiming each file
 * before reading it: `rename` is atomic, so once a file is under its claim name
 * the bytes there are ours. A writer that rewrites the file by path after that
 * point creates a new file at the original path, which is not in `entries`, is
 * never deleted, and makes the parent `rmdir` fail with ENOTEMPTY - reported as
 * a retained destination. A writer that got there first is caught by comparing
 * the claimed bytes against the copy: on a mismatch the file is put back and
 * the move is abandoned with both trees intact, because the destination holds
 * the older content and deleting the source would lose the newer.
 *
 * What remains outside this, as for any copy, is a writer holding an open
 * descriptor that writes through it after the comparison. Staging is still
 * preferred whenever the rename is permitted at all.
 */
/**
 * A claim suffix no entry in this move can already carry.
 *
 * A fixed suffix collides with a source file that legitimately ends in it:
 * claiming `x` would rename it over a real `x.openspec-claim`, and that file's
 * own turn would then fail with ENOENT after part of the live source had
 * already been removed. So draw a fresh suffix per move and prove it against
 * the very set being removed - if no entry ends with the suffix, no claim of
 * one entry can land on another.
 */
function makeClaimSuffix(entries: TreeEntry[]): string {
  const names = entries.map((entry) => entry.relative);
  for (;;) {
    const suffix = `.openspec-claim-${randomUUID()}`;
    if (!names.some((name) => name.endsWith(suffix))) return suffix;
  }
}

/** What the entry holds now, for comparison against the copy. */
async function readEntryIdentity(
  entryPath: string,
  kind: 'file' | 'symlink'
): Promise<string> {
  return kind === 'symlink'
    ? `symlink:${await fs.readlink(entryPath)}`
    : `file:${(await fingerprintFileContents(entryPath)).toString('hex')}`;
}

async function removeVerifiedTree(
  root: string,
  entries: TreeEntry[],
  destination: string
): Promise<void> {
  const claimSuffix = makeClaimSuffix(entries);
  for (const entry of entries) {
    const target = path.join(root, entry.relative);
    if (entry.kind === 'directory') {
      await fs.rmdir(target);
      continue;
    }
    const claimed = target + claimSuffix;
    await fs.rename(target, claimed);
    let claimedIdentity: string;
    let copiedIdentity: string;
    try {
      claimedIdentity = await readEntryIdentity(claimed, entry.kind);
      copiedIdentity = await readEntryIdentity(
        path.join(destination, entry.relative),
        entry.kind
      );
    } catch (error) {
      await fs.rename(claimed, target).catch(() => undefined);
      throw error;
    }
    if (claimedIdentity !== copiedIdentity) {
      await fs.rename(claimed, target).catch(() => undefined);
      throw new Error(
        `${target} changed after it was verified, so the copy at ${destination} ` +
          'does not hold its current content.'
      );
    }
    await fs.rm(claimed, { force: true });
  }
  await fs.rmdir(root);
}

async function copyThenRemoveDirectory(
  source: string,
  dest: string,
  options: {
    verifyCopiedDestination?: (copiedSource: string) => Promise<void>;
  },
  restoreSource?: () => Promise<void>
): Promise<void> {
  let destIsOurs = false;
  let sourceFingerprint: string;
  try {
    sourceFingerprint = await fingerprintDirectoryContents(source);
    await fs.mkdir(dest, { mode: 0o700 });
    destIsOurs = true;
    await copyDirContents(source, dest);
    await options.verifyCopiedDestination?.(source);
    await assertCopiedDirectoryUnchanged(source, dest, sourceFingerprint);
  } catch (copyError) {
    if (destIsOurs) {
      await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
    }
    if (restoreSource) {
      try {
        await restoreSource();
      } catch (restoreError) {
        throw new Error(
          `${copyError instanceof Error ? copyError.message : String(copyError)} ` +
            `Could not restore the staged source at ${source} ` +
            `(${restoreError instanceof Error ? restoreError.message : String(restoreError)}).`
        );
      }
    }
    if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new ArchiveBlockedError(
        'archive_target_exists',
        `Archive '${path.basename(dest)}' already exists.`
      );
    }
    throw copyError;
  }
  let verifiedEntries: TreeEntry[];
  try {
    // Listed before the verification, not after it. A file that arrives before
    // the fingerprint changes it and aborts the move; one that arrives after is
    // not in this set. Listing afterwards would leave a window in which an
    // arrival is both unverified and deletable.
    verifiedEntries = await listTreeEntriesDeepestFirst(source);
    await options.verifyCopiedDestination?.(source);
    await assertCopiedDirectoryUnchanged(source, dest, sourceFingerprint);
  } catch (verificationError) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => undefined);
    if (restoreSource) {
      try {
        await restoreSource();
      } catch (restoreError) {
        throw new Error(
          `${verificationError instanceof Error ? verificationError.message : String(verificationError)} ` +
            `Could not restore the staged source at ${source} ` +
            `(${restoreError instanceof Error ? restoreError.message : String(restoreError)}).`
        );
      }
    }
    throw verificationError;
  }
  try {
    await removeVerifiedTree(source, verifiedEntries, dest);
  } catch (cleanupError) {
    // Removal may already have deleted part of the source, or stopped on an
    // entry that appeared after verification. The destination is now the only
    // complete copy, so never erase it while trying to make this failed move
    // look atomic.
    throw new MoveDestinationRetainedError(
      `Copied ${source} to ${dest}, but could not remove the source at ` +
        `${source} completely ` +
        `(${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}). ` +
        'The complete destination was retained for recovery.'
    );
  }
}

async function moveDirectory(
  src: string,
  dest: string,
  options: {
    verifyCopiedDestination?: (stagedSource: string) => Promise<void>;
  } = {}
): Promise<void> {
  try {
    await fs.rename(src, dest);
  } catch (err: any) {
    const code = err?.code;
    // rename onto a non-empty directory: the destination was taken while the
    // archive was running. Same condition the pre-flight check reports.
    if (code === 'ENOTEMPTY' || code === 'EEXIST') {
      throw new ArchiveBlockedError(
        'archive_target_exists',
        `Archive '${path.basename(dest)}' already exists.`
      );
    }
    if (isFallbackRenameCode(code)) {
      const stagedSource = path.join(path.dirname(src), `.openspec-move-${randomUUID()}`);
      try {
        await fs.rename(src, stagedSource);
      } catch (stageError) {
        const stageCode = (stageError as NodeJS.ErrnoException)?.code;
        if (isFallbackRenameCode(stageCode)) {
          await copyThenRemoveDirectory(src, dest, options);
          return;
        }
        throw new Error(
          `Could not safely stage ${src} before the fallback archive copy ` +
            `(${stageError instanceof Error ? stageError.message : String(stageError)}). ` +
            'No fallback copy was attempted.'
        );
      }
      await copyThenRemoveDirectory(stagedSource, dest, options, async () => {
        await fs.rename(stagedSource, src);
      });
    } else {
      throw err;
    }
  }
}

async function archiveEntryStat(entryPath: string) {
  try {
    return await fs.lstat(entryPath);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    return undefined;
  }
}

async function assertArchiveDestinationAvailable(
  archivePath: string,
  archiveName: string
): Promise<void> {
  if (await archiveEntryStat(archivePath)) {
    throw new ArchiveBlockedError(
      'archive_target_exists',
      `Archive '${archiveName}' already exists.`
    );
  }
}

function archiveClaimPath(archivePath: string): string {
  return path.join(path.dirname(archivePath), '.openspec-archive.lock');
}

function archiveClaimBlocked(archiveName: string, claimPath: string): ArchiveBlockedError {
  return new ArchiveBlockedError(
    'archive_target_exists',
    `Archive '${archiveName}' is already being created. If no archive process is running, ` +
      `remove the stale claim at ${claimPath} and rerun.`
  );
}

interface ArchiveClaim {
  handle: Awaited<ReturnType<typeof fs.open>>;
  contents: string;
}

interface ArchiveClaimFileIdentity {
  dev: bigint;
  ino: bigint;
}

function isSameArchiveClaimFile(
  first: ArchiveClaimFileIdentity,
  second: ArchiveClaimFileIdentity
): boolean {
  return (
    first.ino === second.ino &&
    (first.dev === second.dev || first.dev === 0n || second.dev === 0n)
  );
}

async function releaseArchiveClaim(
  claim: ArchiveClaim,
  claimPath: string
): Promise<void> {
  const owned = await claim.handle.stat({ bigint: true }).catch(() => undefined);
  await claim.handle.close().catch(() => undefined);
  if (owned === undefined) return;
  try {
    // Read between two lstats by design: the identity + content match below
    // proves we still own this claim before unlinking it. This is a concurrent-
    // change detector, not an fd-less race to "fix" (CodeQL js/file-system-race).
    const current = await fs.lstat(claimPath, { bigint: true });
    const contents = await fs.readFile(claimPath, 'utf8');
    const currentAfterRead = await fs.lstat(claimPath, { bigint: true });
    if (
      isSameArchiveClaimFile(current, owned) &&
      isSameArchiveClaimFile(current, currentAfterRead) &&
      contents === claim.contents
    ) {
      await fs.unlink(claimPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function claimArchiveDestination(
  archivePath: string,
  archiveName: string
): Promise<ArchiveClaim> {
  const claimPath = archiveClaimPath(archivePath);
  try {
    const handle = await fs.open(claimPath, 'wx');
    const claim = {
      handle,
      contents: JSON.stringify({ pid: process.pid, nonce: randomUUID() }),
    };
    try {
      await handle.writeFile(claim.contents);
      await handle.sync();
      return claim;
    } catch (error) {
      await releaseArchiveClaim(claim, claimPath).catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw archiveClaimBlocked(archiveName, claimPath);
    }
    throw error;
  }
}

function assertManagedArchivePath(
  allowedDirectory: string,
  managedDir: string,
  allowLinkedLeaf: boolean
): void {
  try {
    if (allowLinkedLeaf) {
      FileSystemUtils.assertPathWithinAllowingLinkedLeaf(allowedDirectory, managedDir);
    } else {
      FileSystemUtils.assertPathWithin(allowedDirectory, managedDir);
    }
  } catch {
    throw new ArchiveBlockedError(
      'archive_path_outside_root',
      `Refusing to archive through a path outside the OpenSpec root: ${managedDir}`
    );
  }
}

function assertArchivePaths(root: ResolvedOpenSpecRoot): void {
  const openspecDir = path.dirname(root.changesDir);
  // openspec/ and changes/ may be project-owned symlinks. archive/ may not
  // leave its changes directory.
  assertManagedArchivePath(root.path, openspecDir, true);
  assertManagedArchivePath(openspecDir, root.changesDir, true);
  assertManagedArchivePath(root.changesDir, root.archiveDir, false);
}

async function assertArchiveChangeDirectory(
  changesDir: string,
  changeName: string,
  changeDir: string
): Promise<void> {
  try {
    const stat = await fs.lstat(changeDir);
    if (stat.isSymbolicLink()) {
      throw new ArchiveBlockedError(
        'archive_change_symlink',
        `Change '${changeName}' is a symbolic link. Replace it with a real directory before archiving.`
      );
    }
    if (stat.isDirectory()) return;
  } catch (error) {
    if (error instanceof ArchiveBlockedError) throw error;
  }
  const available = await listActiveChangeNames(changesDir);
  throw new ArchiveBlockedError(
    'archive_change_not_found',
    available.length > 0
      ? `Change '${changeName}' not found. Available changes: ${available.join(', ')}`
      : `Change '${changeName}' not found. No active changes exist in this root.`
  );
}

async function resolveArchiveChange(changesDir: string, changeName: string): Promise<string> {
  const problem = folderStyleNameProblem(changeName, 'Change name');
  if (problem) {
    throw new ArchiveBlockedError('archive_change_name_invalid', problem);
  }
  const changeDir = path.join(changesDir, changeName);
  await assertArchiveChangeDirectory(changesDir, changeName, changeDir);

  // Archiving a namespace folder moves an active, unfinished change into the
  // archive under a name nobody will look for, and never applies its deltas.
  // That is silent data loss, so it is refused outright rather than warned
  // about (#1846).
  const nested = await findNestedChangesIn(changesDir, changeName);
  if (nested) {
    throw new ArchiveBlockedError(
      'archive_change_is_namespace_folder',
      `Cannot archive '${changeName}': ${describeNestedChange(nested)}`,
      `Rename openspec/changes/${nested.nested[0]}/ to a flat change directory, then archive it.`
    );
  }
  return changeDir;
}

function resolveArchiveDestination(archiveDir: string, changeName: string) {
  const archiveName = ARCHIVE_DATE_PREFIX_PATTERN.test(changeName)
    ? changeName
    : `${formatLocalDate()}-${changeName}`;
  return { archiveName, archivePath: path.join(archiveDir, archiveName) };
}

/** Preflight or move an active change without validating or merging spec bodies. */
export async function archiveOpenSpecChange(
  root: ResolvedOpenSpecRoot,
  change: string,
  preview = false
): Promise<{ archivePath: string; changeRoot: string; changed: boolean }> {
  try {
    if (process.platform === 'win32' && /[<>:"|?*]|[. ]$/u.test(change)) {
      throw new ArchiveBlockedError('archive_change_name_invalid', 'Change name is not a valid Windows directory name.');
    }
    if (change.toLowerCase() === 'archive') {
      throw new ArchiveBlockedError('archive_change_name_invalid', 'The archive directory is not an active change.');
    }
    assertArchivePaths(root);
    const changeRoot = await resolveArchiveChange(root.changesDir, change);
    const { archiveName, archivePath } = resolveArchiveDestination(root.archiveDir, change);
    await assertArchiveDestinationAvailable(archivePath, archiveName);

    const claimPath = archiveClaimPath(archivePath);
    if (preview) {
      if (await archiveEntryStat(claimPath)) throw archiveClaimBlocked(archiveName, claimPath);
      return { archivePath, changeRoot, changed: false };
    }

    assertArchivePaths(root);
    await fs.mkdir(root.archiveDir, { recursive: true });
    const claim = await claimArchiveDestination(archivePath, archiveName);
    try {
      assertArchivePaths(root);
      await assertArchiveChangeDirectory(root.changesDir, change, changeRoot);
      await assertArchiveDestinationAvailable(archivePath, archiveName);
      await moveDirectory(changeRoot, archivePath);
    } finally {
      await releaseArchiveClaim(claim, claimPath).catch(() => undefined);
    }
    return { archivePath, changeRoot, changed: true };
  } catch (error) {
    if (error instanceof OpenSpecError) throw error;
    const diagnostic = toArchiveDiagnostic(error);
    throw new OpenSpecError(diagnostic.message, diagnostic.code, { fix: diagnostic.fix });
  }
}

function statIdentity(value: {
  dev: bigint;
  ino: bigint;
  mode: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}): string {
  return `${value.dev}:${value.ino}:${value.mode}:${value.size}:${value.mtimeNs}:${value.ctimeNs}`;
}
