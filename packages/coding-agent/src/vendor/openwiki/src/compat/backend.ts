/**
 * Structural subset of `deepagents` backend protocol used by the vendored
 * OpenWiki lifecycle. Type-only replacement: no deepagents runtime, model
 * client, or tool framework is part of the OMP distribution.
 */

export interface FileInfo {
  path: string;
  is_dir?: boolean;
  isDir?: boolean;
}

export interface ReadRawData {
  content?: string | Uint8Array;
}

export interface ReadRawResult {
  data?: ReadRawData;
  error?: string;
}

export interface WriteResult {
  path?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface EditResult {
  path?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface DeleteResult {
  path?: string;
  error?: string;
  metadata?: Record<string, unknown>;
}

export interface LsResult {
  path?: string;
  files?: FileInfo[];
  error?: string;
}

export interface BackendProtocolV2 {
  read(filePath: string, offset?: number, limit?: number): Promise<ReadRawResult>;
  readRaw(filePath: string): Promise<ReadRawResult>;
  write(filePath: string, content: string): Promise<WriteResult>;
  edit(
    filePath: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean,
  ): Promise<EditResult>;
  delete(filePath: string): Promise<DeleteResult>;
  ls(dirPath: string): Promise<LsResult>;
}
