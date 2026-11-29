'use strict';

const { registerHooks } = require('node:module');
const { dirname, isAbsolute, join, relative, sep } = require('node:path');
const { pathToFileURL } = require('node:url');

// Tests of the verified-storage path use temporary directories on every CI platform.
// Keep real I/O and write failures while providing the missing volume capability.
const trusted = new Map();
const key = Symbol.for('dbClient.test.trustedStorage');
globalThis[key] = (path, forSync) => {
  for (const [root, simulateSync] of trusted) {
    if (forSync && !simulateSync) continue;
    const child = relative(root, path);
    if (path === dirname(root) || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep))) return true;
  }
  return false;
};

const implementation = JSON.stringify(pathToFileURL(join(__dirname, '../src/private-file.ts')).href);
const fixture = 'data:text/javascript,' + encodeURIComponent(`
  import { hasLocalStorage as local, syncDirectory as sync } from ${implementation};
  export { writePrivateFile } from ${implementation};
  const trusted = globalThis[Symbol.for('dbClient.test.trustedStorage')];
  export function hasLocalStorage(path) { return trusted(path, false) || local(path); }
  export function syncDirectory(path) { return sync(path) || trusted(path, true); }
`);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === './private-file.ts' && /\/(?:profile-store|secret-cleanup-store|used-session-store)\.ts$/.test(context.parentURL ?? '')) {
      return { url: fixture, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

exports.trustStorage = (path, simulateSync = true) => { trusted.set(path, simulateSync); };
