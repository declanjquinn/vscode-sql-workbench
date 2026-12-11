'use strict';

const assert = require('node:assert/strict');
const { execFileSync, execSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { test } = require('node:test');
const { tmpdir } = require('node:os');
const { delimiter, join } = require('node:path');

const root = join(__dirname, '..');

test('the built extension never loads cardinal or pg-native from node_modules folders above the installed VSIX', () => {
  const dir = mkdtempSync(join(tmpdir(), 'db-client-bundle-'));
  try {
    const bundle = join(dir, 'extensions', 'declanjquinn.vscode-sql-workbench-0.0.1', 'dist', 'extension.js');
    // Every build path (package, test:release, the rebuild hook) runs this exact package.json command.
    const build = require('../package.json').scripts.build.split(' && ')[0];
    assert.ok(build.includes('--outfile=dist/extension.js'));
    execSync(build.replace('--outfile=dist/extension.js', `--outfile="${bundle}"`), {
      cwd: root, stdio: 'pipe', env: { ...process.env, PATH: join(root, 'node_modules', '.bin') + delimiter + process.env.PATH },
    });
    // A drive root (C:\node_modules) or shared temp root that another account can write sits above the install.
    for (const name of ['cardinal', 'pg-native']) {
      mkdirSync(join(dir, 'node_modules', name), { recursive: true });
      writeFileSync(join(dir, 'node_modules', name, 'index.js'), `console.log('planted ${name} ran'); module.exports = function () {};`);
    }
    const host = `const Module = require('node:module'); const load = Module._load;
      Module._load = function (request, ...rest) { return request === 'vscode' ? {} : load.call(this, request, ...rest); };
      const extension = require(process.argv[1]); console.log(typeof extension.activate, typeof extension.deactivate);`;
    const output = execFileSync(process.execPath, ['-e', host, bundle], { encoding: 'utf8', env: { ...process.env, NODE_PG_FORCE_NATIVE: '1' } });
    assert.equal(output, 'function function\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the extension ID uses an owned Marketplace publisher, not a placeholder', () => {
  // SecretStorage is keyed by publisher.name, and VS Code updates a VSIX install from any Marketplace item with that ID.
  assert.equal(require('../package.json').publisher, 'declanjquinn');
});
