#!/usr/bin/env node
// Claude Code PreToolUse guard for the read-only project agents, wired in .claude/settings.json.
// Their tool lists already exclude Edit and Write. This limits what their shell can run.
// It is a command allowlist, not an operating-system sandbox.
import { readFileSync } from 'node:fs';

// Every read-only agent is listed, so one that later gains Bash is still restricted.
export const AGENT_PROGRAMS = Object.freeze({
  'gateway-explorer': [],
  'gateway-product-copy': [],
  'gateway-ui-auditor': [],
  'pr-reviewer': ['git', 'gh'],
  'work-package-planner': ['git'],
});

const GIT_SUBCOMMANDS = new Set(['blame', 'cat-file', 'diff', 'grep', 'hash-object', 'log', 'ls-files', 'ls-tree', 'merge-base', 'rev-list', 'rev-parse', 'show', 'status']);
const GH_SUBCOMMANDS = new Set(['pr checks', 'pr diff', 'pr list', 'pr view', 'run list', 'run view']);
// Git options that write a file or start another program. Git accepts abbreviated long options.
const UNSAFE_GIT_OPTIONS = ['--exec', '--ext-diff', '--filters', '--open-files-in-pager', '--output', '--textconv', '--upload-pack'];

// Split one plain command into words. Anything a shell could expand or chain returns null.
export function words(command) {
  if (typeof command !== 'string' || /[\0\r\n]/u.test(command)) return null;
  const found = [];
  let word = null;
  let quote = '';
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = '';
      else if (quote === '"' && '$`\\!'.includes(char)) return null;
      else word += char;
    } else if (char === ' ' || char === '\t') {
      if (word !== null) found.push(word);
      word = null;
    } else if (';&|<>(){}$`\\!#*?[]'.includes(char) || (word === null && '~='.includes(char))) {
      return null;
    } else {
      word ??= '';
      if (char === '"' || char === "'") quote = char;
      else word += char;
    }
  }
  if (quote) return null;
  if (word !== null) found.push(word);
  return found;
}

export function allowed(agent, command) {
  const argv = words(command);
  if (!argv || !AGENT_PROGRAMS[agent]?.includes(argv[0])) return false;
  // --web starts a browser and --watch never returns.
  if (argv[0] === 'gh') return GH_SUBCOMMANDS.has(`${argv[1]} ${argv[2]}`)
    && !argv.slice(3).some(arg => /^(?:--(?:web|watch)(?:=|$)|-[^-]*w)/u.test(arg));
  const [subcommand, ...args] = argv.slice(argv[1] === '--no-pager' ? 2 : 1);
  if (!GIT_SUBCOMMANDS.has(subcommand)) return false;
  if (subcommand === 'hash-object' && args.some(arg => /^-[^-]*w/u.test(arg))) return false;
  // git grep -O starts a program on the matched files; -O also hides in bundles such as -lOvim.
  if (subcommand === 'grep' && args.some(arg => /^-[^-]*O/u.test(arg))) return false;
  return !args.some(arg => {
    const name = arg.split('=')[0];
    return name.length > 2 && name.startsWith('--') && UNSAFE_GIT_OPTIONS.some(option => option.startsWith(name));
  });
}

// Returns the reason to block, or null to leave the call to the normal permission rules.
export function decide(input) {
  const agent = input?.agent_type;
  if (!Object.hasOwn(AGENT_PROGRAMS, agent ?? '') || input.tool_name !== 'Bash') return null;
  if (allowed(agent, input.tool_input?.command)) return null;
  const programs = AGENT_PROGRAMS[agent];
  return `${agent} is read-only. ${programs.length ? `Allowed: one plain read-only ${programs.join(' or ')} command per call.` : 'It has no shell access.'}`;
}

// An explicit flag, not a path comparison, selects hook mode: a mismatch must not exit 0 silently.
if (process.argv.includes('--hook')) {
  // Exit 2 is a decision to block, which the hook command passes through. Any other failure,
  // including unreadable input, leaves the hook command to block the read-only agents itself.
  try {
    const reason = decide(JSON.parse(readFileSync(0, 'utf8')));
    if (reason) { console.error(reason); process.exitCode = 2; }
  } catch {
    console.error('The read-only agent guard could not read the tool call.');
    process.exitCode = 3;
  }
}
