import { execFileSync } from 'node:child_process';
import { closeSync, fsyncSync, lstatSync, openSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const linuxLocalFilesystems = new Set([0xef53, 0x58465342, 0x9123683e]); // ext2/3/4, XFS, Btrfs
const macLocalVolumes = new Map<string, boolean>();

/** Desktop VS Code also exposes its native profile directory through vscode-userdata. The volume is checked separately. */
export function unverifiedStorageUri(uri: { scheme?: string; authority?: string }, desktop: boolean): boolean {
  return !!uri.authority || !!uri.scheme && uri.scheme !== 'file' && !(desktop && uri.scheme === 'vscode-userdata');
}

/** Only these local namespaces can use directory sync as publication evidence. */
export function hasLocalStorage(path: string): boolean {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return false;
  for (;;) {
    try {
      const type = statfsSync(path).type;
      if (process.platform === 'linux') return linuxLocalFilesystems.has(type >>> 0);
      // Darwin filesystem type numbers are assigned by the kernel. Ask the OS for the filesystem name.
      const volume = `${statSync(path).dev}:${type}`;
      if (!macLocalVolumes.has(volume)) {
        try {
          execFileSync('/bin/df', ['-T', 'apfs,hfs', path], { stdio: 'ignore', timeout: 1_000 });
          macLocalVolumes.set(volume, true);
        } catch { macLocalVolumes.set(volume, false); }
      }
      return macLocalVolumes.get(volume) === true;
    } catch (error) {
      const parent = dirname(path);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) return false;
      // A dangling symlink is not evidence for the volume containing the intended destination.
      try { if (lstatSync(path, { throwIfNoEntry: false })) return false; }
      catch { return false; }
      path = parent;
    }
  }
}

/** Flush a newly staged private file before its caller publishes the final path. */
export function writePrivateFile(path: string, contents: string) {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(fd, contents);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

export function syncDirectory(path: string) {
  try {
    const fd = openSync(path, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes(code ?? '') ||
        (process.platform === 'win32' && ['EISDIR', 'EPERM', 'EBADF'].includes(code ?? ''))) return false;
    throw error;
  }
}
