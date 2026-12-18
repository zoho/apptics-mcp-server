/**
 * Reading project files that the project itself may have made hostile.
 *
 * A committed symlink or special file can stand where a source file is expected: `AAA.swift ->
 * /dev/fd/0` makes a plain `fs.readFile` read the MCP server's own stdin and never return, a named
 * FIFO blocks the open itself, and `/dev/zero` streams forever. One such read wedges the whole
 * server (every later request, ping included, waits behind it). So every read here opens with
 * O_NONBLOCK (opening a FIFO returns at once instead of waiting for a writer), checks on the open
 * handle that it is a regular file, and reads at most a fixed number of bytes.
 */

import { constants as fsConstants, openSync, fstatSync, readSync, closeSync } from 'fs';
import * as fs from 'fs/promises';

const { O_RDONLY, O_NONBLOCK } = fsConstants;

/** Default cap for a source file read while scanning (real Swift/ObjC sources are far smaller). */
export const MAX_SOURCE_FILE_BYTES = 8 * 1024 * 1024;

/**
 * The text of `file` if it is a regular file (symlinks are followed to their target), at most
 * `maxBytes` of it; undefined if it is missing, unreadable or not a regular file (a FIFO, device,
 * socket or directory). For scanners, where a skipped file is simply not a match.
 */
export async function readRegularFileText(file: string, maxBytes = MAX_SOURCE_FILE_BYTES): Promise<string | undefined> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(file, O_RDONLY | O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return undefined;
    const length = Math.min(stats.size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * The whole text of `file`, which must be a regular file no larger than `maxBytes`. For files the
 * tools go on to edit or rely on in full, where a truncated or skipped read would be wrong.
 */
export async function readWholeRegularFileText(file: string, label: string, maxBytes = MAX_SOURCE_FILE_BYTES): Promise<string> {
  return (await readWholeRegularFile(file, label, maxBytes)).toString('utf8');
}

/** `readWholeRegularFileText` as bytes (for files that may be binary, such as a binary plist). */
export async function readWholeRegularFile(file: string, label: string, maxBytes = MAX_SOURCE_FILE_BYTES): Promise<Buffer> {
  const handle = await fs.open(file, O_RDONLY | O_NONBLOCK);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error(`${label} "${file}" is not a regular file (a link to a device, pipe or directory); refusing to read it.`);
    }
    if (stats.size > maxBytes) {
      throw new Error(`${label} "${file}" is larger than ${maxBytes} bytes; refusing to read it.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** True when `file` (symlinks followed) is a regular file. Opens without blocking. */
export async function isRegularFile(file: string): Promise<boolean> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, O_RDONLY | O_NONBLOCK);
    return (await handle.stat()).isFile();
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Result of a synchronous bounded read. */
export type SyncReadResult =
  | { kind: 'missing' }
  | { kind: 'not-regular' }
  | { kind: 'too-large' }
  | { kind: 'ok'; data: Buffer };

/** Synchronous `readRegularFileText` for code that cannot await, distinguishing why nothing was read. */
export function readRegularFileSync(file: string, maxBytes: number): SyncReadResult {
  let fd: number;
  try {
    fd = openSync(file, O_RDONLY | O_NONBLOCK);
  } catch {
    return { kind: 'missing' };
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { kind: 'not-regular' };
    if (stats.size > maxBytes) return { kind: 'too-large' };
    const buffer = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < stats.size) {
      const bytesRead = readSync(fd, buffer, offset, stats.size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return { kind: 'ok', data: buffer.subarray(0, offset) };
  } catch {
    return { kind: 'missing' };
  } finally {
    closeSync(fd);
  }
}
