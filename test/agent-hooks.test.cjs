'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } = require('node:fs');
const { test } = require('node:test');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const commands = file => new Set(Object.values(JSON.parse(readFileSync(join(__dirname, '..', file), 'utf8')).hooks)
  .flatMap(groups => groups.flatMap(group => group.hooks.map(hook => hook.command))));

test('agent hooks run only the project checkout\'s rebuild script, never one found from a foreign working directory', { skip: process.platform === 'win32' }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'db-client-hooks-')));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir };
    delete env.CLAUDE_PROJECT_DIR;
    const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, stdio: 'pipe' });
    const project = join(dir, 'project');
    mkdirSync(join(project, 'src'), { recursive: true });
    git('init', '-q', project);
    git('-C', project, 'commit', '-q', '--allow-empty', '-m', 'fixture');
    git('-C', project, 'worktree', 'add', '-q', '--detach', join(dir, 'worktree'));
    mkdirSync(join(dir, 'outside', 'scripts'), { recursive: true });
    git('init', '-q', join(dir, 'foreign'));
    const own = `${project}/scripts/rebuild-vsix.py\n`;
    const run = (command, cwd, projectDir) => {
      const outputs = ['sh', 'bash'].map(shell => spawnSync(shell, ['-c', command.replace('python3 ', 'echo ')], {
        cwd, encoding: 'utf8', env: projectDir ? { ...env, CLAUDE_PROJECT_DIR: projectDir } : env,
      }).stdout);
      assert.equal(outputs[0], outputs[1]);
      return outputs[0];
    };
    const claude = commands('.claude/settings.json');
    const codex = commands('.codex/hooks.json');
    assert.equal(claude.size, 1);
    assert.equal(codex.size, 1);
    for (const command of [...claude, ...codex]) {
      for (const cwd of [project, join(project, 'src'), join(dir, 'worktree')]) assert.equal(run(command, cwd, project), own);
      // Git discovery fails here, so nothing may fall back to ./scripts/rebuild-vsix.py.
      assert.equal(run(command, join(dir, 'outside'), project), '');
    }
    // Codex sets no project variable; Claude Code also refuses another repository and a missing CLAUDE_PROJECT_DIR.
    const [command] = claude;
    assert.equal(run(command, join(dir, 'foreign'), project), '');
    assert.equal(run(command, project, undefined), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
