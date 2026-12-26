import { promises as fs } from 'fs';
import path from 'path';
import { getTaskProgressDetailForChange, type SchemaGlobCache } from '../utils/task-progress.js';
import { MarkdownParser } from './parsers/markdown-parser.js';
import type { DiscoveredSpec } from '../utils/spec-discovery.js';

export interface ChangeListInfo {
  name: string;
  completedTasks: number;
  totalTasks: number;
  lastModified: Date;
  status: 'no-tasks' | 'complete' | 'in-progress';
  unreadableTaskFiles?: string[];
}

/**
 * An entry that cannot be dated because it no longer resolves: it was removed
 * after `readdir` listed it, or it is a symlink whose target is missing (an
 * Emacs `.#file` lock) or that loops back on itself.
 */
function isUnresolvableEntryError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ELOOP';
}

/**
 * Get the most recent modification time of any file in a directory (recursive).
 * Falls back to the directory's own mtime if no files are found.
 * Archived links use their own mtime: moving a change can break relative targets.
 */
async function getLastModified(dirPath: string, archived: boolean = false): Promise<Date> {
  let latest: Date | null = null;

  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else {
          const stat = archived && entry.isSymbolicLink()
            ? await fs.lstat(fullPath)
            : await fs.stat(fullPath);
          if (latest === null || stat.mtime > latest) {
            latest = stat.mtime;
          }
        }
      } catch (error) {
        // Skip the one entry rather than fail the listing of every change.
        if (!isUnresolvableEntryError(error)) throw error;
      }
    }
  }

  await walk(dirPath);

  // If no files found, use the directory's own modification time
  if (latest === null) {
    const dirStat = await fs.stat(dirPath);
    return dirStat.mtime;
  }

  return latest;
}

export async function getChangeListInfo(
  changesDir: string,
  name: string,
  projectRoot: string,
  schemaCache: SchemaGlobCache,
  archived = false,
): Promise<ChangeListInfo> {
  const { total, completed, unreadable } = await getTaskProgressDetailForChange(changesDir, name, projectRoot, schemaCache);
  return {
    name,
    completedTasks: completed,
    totalTasks: total,
    lastModified: await getLastModified(path.join(changesDir, name), archived),
    status: total === 0 ? 'no-tasks' : completed === total ? 'complete' : 'in-progress',
    ...(unreadable.length ? { unreadableTaskFiles: unreadable } : {}),
  };
}

export async function getSpecRequirementCount({ id, specFile }: DiscoveredSpec): Promise<number> {
  const content = await fs.readFile(specFile, 'utf-8');
  return new MarkdownParser(content).parseSpec(id).requirements.length;
}
