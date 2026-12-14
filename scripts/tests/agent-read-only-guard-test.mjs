import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AGENT_PROGRAMS, allowed, decide } from '../agent-read-only-guard.mjs';

const call = (agent_type, command) => ({ agent_type, tool_name: 'Bash', tool_input: { command } });

test('read-only agents can inspect', () => {
  for (const command of ['git rev-parse --show-toplevel', 'git status --short --branch', 'git --no-pager log --oneline -5', 'git diff --check origin/main...HEAD', 'git diff HEAD~1 --stat', 'git show "HEAD^{commit}" --stat', "git log --format='%H %s'", 'git hash-object AGENTS.md README.md', 'git grep -n agent_type', "git grep -l -E 'a|b' -- scripts", 'git merge-base origin/main HEAD']) {
    for (const agent of ['pr-reviewer', 'work-package-planner']) assert.equal(allowed(agent, command), true, command);
  }
  for (const command of ['gh pr view 35 --json state,headRefOid', 'gh pr checks 35 --required', 'gh pr diff 35', 'gh run view 1 --log']) {
    assert.equal(allowed('pr-reviewer', command), true, command);
    assert.equal(allowed('work-package-planner', command), false, command);
  }
});

test('read-only agents cannot write, chain, expand or run other programs', () => {
  const blocked = [
    'git commit -m x', 'git push', 'git add .', 'git checkout main', 'git reset --hard', 'git branch -D x', 'git stash', 'git config user.name x', 'git grep -Ovim x', 'git grep -lOvim x', 'git grep -O x', 'git grep --open-files-in-pager=vim x', 'git grep --textconv x',
    'git -c core.pager=touch log', 'git -C /tmp status', 'git diff --output=out.txt', 'git log --outp=out.txt', 'git show --ext-diff HEAD', 'git cat-file --filters HEAD:x', 'git diff --textconv',
    'git hash-object -w AGENTS.md', 'git hash-object -tblob -w x', 'git status; rm -rf .', 'git status && touch x', 'git status | tee x', 'git log > x', 'git log < x',
    'git show $(touch x)', 'git show `touch x`', 'git log --format="$(touch x)"', 'git status\ntouch x', 'git status &', 'git diff =(touch x)', 'git status \\', 'git log "unterminated',
    'GIT_EXTERNAL_DIFF=touch git diff', '/usr/bin/git status', 'env git status', 'bash -c "git status"', 'node scripts/verification-impact.mjs a b', './scripts/check.sh', 'npm test', 'touch x', 'rm x', '',
    'gh pr view 35 --web', 'gh pr view 35 -w', 'gh pr view 35 -cw', 'gh pr checks 35 --watch', 'gh pr diff --web=true', 'gh run view 1 --web', 'gh api repos/o/r', 'gh pr merge 35', 'gh pr comment 35 -b x', 'gh pr ready 35', 'gh pr review 35 --approve', 'gh run download 1', 'gh auth token', 'gh -R o/r pr merge 35',
  ];
  for (const agent of Object.keys(AGENT_PROGRAMS)) {
    for (const command of blocked) assert.equal(allowed(agent, command), false, `${agent}: ${command}`);
  }
  for (const agent of ['gateway-explorer', 'gateway-product-copy', 'gateway-ui-auditor']) assert.equal(allowed(agent, 'git status'), false, agent);
});

test('the guard restricts only the named read-only agents', () => {
  for (const agent of [undefined, 'general-purpose', 'claude', 'toString', '__proto__']) assert.equal(decide(call(agent, 'rm -rf build')), null, String(agent));
  assert.equal(decide(call('pr-reviewer', 'git status')), null);
  assert.match(decide(call('pr-reviewer', 'touch x')), /read-only/u);
  assert.match(decide(call('gateway-explorer', 'git status')), /no shell access/u);
  assert.match(decide({ agent_type: 'pr-reviewer', tool_name: 'Bash' }), /read-only/u);
});

test('the registered hook command blocks read-only agents, and nothing else, even when the guard is broken', () => {
  const settings = JSON.parse(readFileSync(resolve('.claude/settings.json'), 'utf8'));
  const [hook] = settings.hooks.PreToolUse.find(entry => entry.matcher === 'Bash').hooks;
  const run = (input, projectDir = resolve('.')) => spawnSync('sh', ['-c', hook.command], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir } }).status;
  const input = (agent, command) => JSON.stringify(call(agent, command));
  assert.equal(run(input(undefined, 'touch x')), 0);
  assert.equal(run(input('general-purpose', 'touch x')), 0);
  assert.equal(run(input('pr-reviewer', 'git status')), 0);
  assert.equal(run(input('pr-reviewer', 'touch x')), 2);
  assert.equal(run(JSON.stringify(call('pr-reviewer', 'touch x'), null, 2)), 2);
  // The guard's own block stands even where the fallback pattern would not match.
  assert.equal(run(input('pr-reviewer', 'touch x').replace('pr-reviewer', 'pr\\u002dreviewer')), 2);
  assert.equal(run('not json'), 0);
  assert.equal(run('{"agent_type":"pr-reviewer",'), 2, 'unreadable input still blocks a read-only agent');
  const root = mkdtempSync(join(tmpdir(), 'guard-broken-'));
  try {
    const missing = join(root, 'missing');
    const linked = join(root, 'linked');
    symlinkSync(resolve('.'), linked);
    assert.equal(run(input('pr-reviewer', 'touch x'), linked), 2, 'a symlinked project path still blocks');
    for (const agent of Object.keys(AGENT_PROGRAMS)) assert.equal(run(input(agent, 'git status'), missing), 2, agent);
    assert.equal(run(input(undefined, 'git status'), missing), 0);
    assert.equal(run(input('general-purpose', 'git status'), missing), 0);
    assert.equal(run(input(undefined, 'echo \'"agent_type":"pr-reviewer"\''), missing), 0, 'a command cannot pose as an agent');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
