import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ConnConfig } from './drivers.ts';

const maxCaBytes = 1024 * 1024;

/** A CA is a small regular file. A device, FIFO or huge file swapped in at its path would hang or exhaust the extension host. */
export async function readCa(path: string) {
  // Non-blocking, so opening a FIFO cannot wait for a writer.
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    // An empty size is not trusted either: procfs files report 0 and readFile then reads to an EOF that may never come.
    const observedSize = Number(info.size);
    if (!info.isFile() || !Number.isSafeInteger(observedSize) || observedSize <= 0 || observedSize > maxCaBytes) {
      throw new Error(`The CA certificate must be a non-empty regular file of at most 1 MiB: ${path}`);
    }
    // stat can race a writer, so bound the bytes read rather than trusting the reported size.
    const buffer = Buffer.allocUnsafe(observedSize + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const { bytesRead } = await file.read(buffer, bytes, buffer.length - bytes, null);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    if (!bytes || bytes > observedSize) throw new Error(`The CA certificate changed while it was being read: ${path}`);
    const contents = buffer.subarray(0, bytes);
    return { contents, fingerprint: createHash('sha256').update(contents).digest('hex') };
  } finally {
    await file.close();
  }
}

/** Use the exact bytes whose digest was approved, even if the path changes during connection setup. */
export async function approvedCa(cfg: Pick<ConnConfig, 'ca' | 'caFingerprint'>): Promise<Buffer | undefined> {
  if (!cfg.ca) return;
  const edit = 'Open Edit Connection, select the CA certificate again, and approve its fingerprint.';
  if (!cfg.caFingerprint) throw new Error(`This private CA has no approved fingerprint. ${edit}`);
  const { contents, fingerprint } = await readCa(cfg.ca);
  if (fingerprint !== cfg.caFingerprint) throw new Error(`The private CA file changed since it was approved. ${edit}`);
  return contents;
}
