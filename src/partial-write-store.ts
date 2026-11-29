import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, mkdirSync, opendirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ConnectionActionError } from './connection-error.ts';
import type { ConnConfig } from './drivers.ts';
import { endpointTarget } from './operation-target.ts';
import { syncDirectory, writePrivateFile } from './private-file.ts';

const snapshotLimit = 128;
const noticeId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const targetPrefix = (cfg: ConnConfig) => createHash('sha256').update(endpointTarget(cfg)).digest('hex') + '-';

/** Pending write reviews shared by extension hosts using the same global storage. */
export class PartialWriteStore {
  private readonly root: string;

  constructor(storage: string) {
    this.root = join(storage, 'pending-write-reviews');
  }

  record(cfg: ConnConfig): void {
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      // An exclusive create publishes the complete marker because its name carries all its state.
      writePrivateFile(join(this.root, targetPrefix(cfg) + randomUUID()), '');
      syncDirectory(this.root);
      syncDirectory(dirname(this.root));
      syncDirectory(dirname(dirname(this.root)));
    } catch (cause) {
      throw new ConnectionActionError('Could not save the pending write review. Check what changed and repair extension storage before retrying.', { cause });
    }
  }

  pending(cfg: ConnConfig): readonly string[] {
    try {
      const prefix = targetPrefix(cfg);
      mkdirSync(this.root, { recursive: true, mode: 0o700 });
      accessSync(this.root, constants.W_OK);
      const directory = opendirSync(this.root);
      const snapshot: string[] = [];
      try {
        while (snapshot.length < snapshotLimit) {
          const entry = directory.readSync();
          if (!entry) break;
          if (!entry.name.startsWith(prefix)) continue;
          const id = entry.name.slice(prefix.length);
          if (!entry.isFile() || !noticeId.test(id)) throw new Error('Invalid pending write review marker.');
          snapshot.push(id);
        }
      } finally { directory.closeSync(); }
      return snapshot;
    } catch (cause) {
      throw new ConnectionActionError('Could not read pending write reviews. Check extension storage before trying another write.', { cause });
    }
  }

  acknowledge(cfg: ConnConfig, snapshot: readonly string[]): void {
    if (!snapshot.length) return;
    try {
      const prefix = targetPrefix(cfg);
      if (snapshot.some(id => !noticeId.test(id))) throw new Error('Invalid pending write review snapshot.');
      for (const id of snapshot) {
        try { unlinkSync(join(this.root, prefix + id)); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      syncDirectory(this.root);
    } catch (cause) {
      throw new ConnectionActionError('Could not acknowledge pending write reviews. Check extension storage before trying another write.', { cause });
    }
  }
}
