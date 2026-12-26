import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const MISSING_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
const isMissing = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && MISSING_CODES.has(String((error as { code?: unknown }).code));

/** The four fs calls the bounded read makes; a seam so a test can change the file between them. */
export interface BoundedReadIo {
  openSync(path: string, flags: number): number;
  fstatSync(fd: number): { isFile(): boolean };
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: null): number;
  closeSync(fd: number): void;
}

export const NODE_IO: BoundedReadIo = { openSync, fstatSync, readSync, closeSync };
/** Bytes asked for per read call. Memory follows the file, never the limit. */
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * The file's bytes, `'missing'`, or `'unreadable'`. A symlink is followed, as
 * the CLI follows it. The path is opened without blocking and judged on the
 * open descriptor, so a FIFO put there cannot hang the caller and the file
 * checked is the file read. Only a regular file is read. It is read in chunks
 * to END OF FILE, not to the size a stat reported, so bytes appended after
 * the stat are read too; the read stops, as `'unreadable'`, once it holds one
 * byte more than `maxBytes`.
 */
export function readBounded(path: string, maxBytes: number, io: BoundedReadIo = NODE_IO): Buffer | 'missing' | 'unreadable' {
  let fd: number;
  try {
    // O_NONBLOCK is absent on Windows, where there is no FIFO to block on.
    fd = io.openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error: unknown) {
    return isMissing(error) ? 'missing' : 'unreadable';
  }
  try {
    if (!io.fstatSync(fd).isFile()) return 'unreadable';
    const chunks: Buffer[] = [];
    let total = 0;
    while (total <= maxBytes) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK_BYTES, maxBytes + 1 - total));
      const read = io.readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) return Buffer.concat(chunks, total);
      chunks.push(chunk.subarray(0, read));
      total += read;
    }
    return 'unreadable';
  } catch {
    return 'unreadable';
  } finally {
    io.closeSync(fd);
  }
}
