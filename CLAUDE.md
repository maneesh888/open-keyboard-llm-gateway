# LLM Gateway

`AGENTS.md`, imported below, is the canonical policy. It is shared with Codex, as are `.agents/` and `.codex/`, so change skills and agents there.

@AGENTS.md

## Claude Code
- Every rule that names Codex applies to Claude Code too. The exception is the review services in `docs/CODE_REVIEW_SECURITY.md`: they stay Codex services, and a Claude review never counts as one of them.
- `$name` means the project skill `name`. `.claude/skills/` points at `.agents/skills/`. `plan-llm-gateway-work-package` runs only when the user calls it; the planner subagent reads its file by path.
- The agents `AGENTS.md` names are subagents in `.claude/agents/`, each following its `.codex/agents/` file. When `AGENTS.md` routes to one, that counts as the user asking for it. Start `pr-reviewer` by name, never as a fork of the implementation session.
- Models: Opus for review and product copy, Sonnet for planning and usability audits, Haiku for bounded lookup. The models named in `docs/DEVELOPMENT_WORKFLOW.md` are the Codex ones.
- Read-only is weaker here than in Codex. No subagent has Edit or Write, and `gateway-explorer`, `gateway-product-copy` and `gateway-ui-auditor` have no shell. `pr-reviewer` and `work-package-planner` have Bash, limited by the `PreToolUse` hook in `.claude/settings.json` to single read-only `git` commands, plus read-only `gh pr` and `gh run` for the reviewer (`scripts/agent-read-only-guard.mjs`). This is a command allowlist, not a sandbox. It needs hooks enabled and Claude Code to report each subagent's name to the hook. If the guard itself cannot run, those agents are blocked and other sessions are not. The guard and its wiring come from the checked-out tree, so a change to either is enforced by its own version: check it in the diff. The reviewer cannot run repository scripts or `gh api`, so put classifier output and unresolved-thread state in its packet.
- A new skill or agent needs its link or wrapper in `.claude/`; the workflow policy test checks the existing ones.

## What
API gateway for Ollama with API key auth, rate limiting, logging.
TypeScript + Hono + Vitest + Docker.

## Run
- Dev: npm run dev
- Test: npm test
- Build: npm run build
- Docker: docker compose up -d

## Structure
- src/middleware/ - auth and rate limiting
- src/proxy/ - Ollama proxy
- src/keys/ - API key management
- src/logging/ - request logging
- tests/ - Vitest tests

## Key Decisions
- Hono over Express: lighter, faster, native fetch API
- In-memory rate limiting: no Redis dependency
- File-based keys: simple, hot-reloadable
- Multi-stage Docker build: small image
