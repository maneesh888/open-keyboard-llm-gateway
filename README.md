# LLM Gateway

The admin tester's semantic diagnostic cases and the read-only Operations catalog come from the
pinned `Vendor/semantic-prompt-contract` version `3.1.1` package. This path is a checkout of a separate
repository, and the gateway repository's immutable gitlink pins it to one exact commit/version. The
gateway owns transport, authentication, rate limits, logging, and provider routing; it preserves
client messages and does not inject application prompt instructions.

For a fresh checkout, clone with the submodule initialized:

```bash
git clone --recurse-submodules https://github.com/maneesh888/open-keyboard-llm-gateway.git
```

For an existing clone, or if `Vendor/semantic-prompt-contract` is empty, recover the pinned checkout
from the gateway repository root:

```bash
git submodule update --init --recursive
```

Contract validation requires Git and npm with Node.js `^22.12.0` or `^24.0.0`. Do not edit the
vendored checkout directly. Make contract changes in the standalone `semantic-prompt-contract`
repository, validate and version them there, then deliberately advance this repository's submodule
gitlink. Run `./scripts/check-semantic-prompt-contract.sh` after initialization and whenever the
pinned contract changes.

A self-hosted API gateway for routing AI requests through user-controlled infrastructure. It authenticates API keys, applies per-key limits, proxies OpenAI-compatible chat requests to local/private model backends, and provides an admin UI for managing keys and testing live requests.

> Companion backend for [Open Keyboard](../open-keyboard): the iOS keyboard uses this gateway for API-key auth, model discovery, rate limiting, and OpenAI-compatible chat completions while keeping infrastructure under user control.

## Current capabilities

- API-key authentication for `/v1/*` routes.
- Per-key rate limits, model defaults, enabled/disabled status, and owner metadata.
- Hot-reloaded key configuration for file-based local operation.
- Admin API and responsive admin web UI at `/ui`.
- API key dashboard with create, edit, disable, delete, reveal, copy, and test actions.
- Key tester for validating a selected key and model through `/v1/chat/completions` with a connection smoke, pinned semantic diagnostic cases, and custom messages.
- Transparent forwarding of client-owned Chat Completions messages and backend-supported response formats.
- Model discovery through the configured backend, with optional Apfel routing for `apple-foundationmodel` when configured.
- JSON request logging without exposing Authorization headers.
- Cumulative hygiene/quick/full release gates, committed hooks, and read-only GitHub CI.

## Architecture

```
Client (iPhone/OpenClaw/etc.)
        │
        │  Bearer sk-xxx
        ▼
┌─────────────────────┐
│    LLM Gateway      │  :8080
│  ┌───────────────┐  │
│  │  Auth Check   │  │  validate key
│  ├───────────────┤  │
│  │ Rate Limiter  │  │  per-key limits
│  ├───────────────┤  │
│  │    Logger     │  │  JSON logs
│  ├───────────────┤  │
│  │Provider Router│  │  select Ollama or Apfel
│  └───────────────┘  │
└─────────────────────┘
        │
        ▼
┌─────────────────────┐
│      Ollama         │  :11434
│  gemma4:26b-a4b...  │
└─────────────────────┘
```

Optional Apfel support can route `apple-foundationmodel` requests to an Apfel OpenAI-compatible server when `APFEL_HOST` or `apfelHost` is configured. See `docs/APFEL_PORTAL_POC.md` for the PoC notes and constraints.

## Admin UI

The current admin UI uses a single **Keys** / **Tester** / **Operations** navigation bar. The Keys page provides **New key**, **Open in tester**, explicit copy/reveal controls, model-state labels, and a per-key action menu. The Tester offers a connection smoke, test cases from the pinned generated contract adapter, and a custom-message option. The separate Operations page lists the pinned semantic operation catalog without replacing the tester's current selection.

Use `docs/BROWSER_SMOKE_PLAN.md` to capture sanitized, exact-head UI evidence. Do not retain screenshots that expose API keys, admin tokens, private prompts, raw model responses, or server paths, and do not use an older capture as proof of the current UI.

## Setup

### 1. Bootstrap local config

For a fresh local machine, run one command from the repo root to set up config and start the gateway on localhost:

```bash
npm run dev:bootstrap
```

The bootstrap command installs npm dependencies, creates missing local runtime files, prompts for an admin UI password, writes `config/admin.json` with a bcrypt password hash and JWT secret, writes `config/config.json`, creates one enabled API key in `config/keys.json`, and starts the local gateway when run through `npm run dev:bootstrap`. It does not overwrite existing local config files and it does not print generated secrets.

To create the default key for a specific Ollama model and pull it during setup:

```bash
npm run dev:bootstrap -- --model llama3.2:latest --pull
```

Useful options:

```bash
npm run bootstrap
npm run bootstrap -- --ollama-host http://localhost:11434
npm run bootstrap -- --skip-install
LLM_GATEWAY_ADMIN_PASSWORD='use-a-long-local-password' npm run bootstrap
```

`npm run bootstrap` is setup-only and exits after writing any missing config. `npm run dev:bootstrap` runs the same setup and then keeps the gateway running in the foreground.

### 2. Run locally

```bash
npm run dev
```

Then open:

```bash
open http://localhost:8080/ui
```

### Manual setup

If you do not want the bootstrap script to generate local config, copy the examples and replace all placeholder secrets yourself:

```bash
cp config/keys.example.json config/keys.json
cp config/config.example.json config/config.json
cp config/admin.example.json config/admin.json
```

### Run with Docker

```bash
docker compose build
docker compose up -d
docker compose logs -f
```

Safe revision-bound deployment for the Mac Docker staging gateway and the native OnePlus 7T production gateway is documented in [Gateway deployment](docs/DEPLOYMENT.md). The deployment entry point is plan-only by default and requires separate authorization plus exact target/revision confirmation before apply. An explicit unmerged-branch test route is limited to the loopback Mac staging target and leaves the production `origin/main` requirement unchanged.

## Managing Keys

Keys are defined in `config/keys.json` and hot-reloaded every 5 seconds — no restart needed.

**Add a key:**
```json
{
  "id": "key_003",
  "name": "My App",
  "key": "sk-my-app-secret",
  "enabled": true,
  "rateLimit": 60,
  "allowedModels": ["*"],
  "createdAt": "2026-04-14T00:00:00Z"
}
```

**Revoke a key:** set `"enabled": false` or remove the entry.

**Restrict models:** set `"allowedModels": ["gemma4:26b-a4b-it-q4_K_M"]` to limit which models a key can use.

**Use a lighter sub-model:** set `"modelConfig.model"` to the exact lighter model or sub-model exposed by your backend. Optional `"modelConfig.effort"` is only a request-level reasoning hint for compatible backends; the gateway does not infer hidden effort tiers.

## Admin API and Web UI

The gateway includes an admin API for managing API keys programmatically and a browser UI for common operations.

### 1. Enable Admin API

```bash
cp config/admin.example.json config/admin.json
# Edit config/admin.json before starting the server.
```

There are **no usable default admin credentials**. You must generate both values yourself:

- `passwordHash`: bcrypt hash of a strong admin password.
- `jwtSecret`: long random secret, at least 32 bytes.

Example bcrypt hash generation:

```bash
node -e "const bcrypt=require('bcryptjs'); bcrypt.hash(process.argv[1], 12).then(console.log)" 'replace-with-a-long-random-password'
```

Example JWT secret generation:

```bash
openssl rand -base64 48
```

Do not expose `/admin` or `/ui` to the internet without HTTPS, strong credentials, and either gateway admin login throttling or an external reverse proxy/WAF/auth layer.

Admin login throttling uses direct-connection scope by default. If you deploy behind a reverse proxy and want per-client IP throttling/logging, configure `trustedProxies` in `config/config.json` with only your trusted proxy CIDR ranges; forwarded IP headers are ignored unless that trusted-proxy mode is enabled.

### 2. Open the admin UI

```bash
npm run dev
open http://localhost:8080/ui
```

The UI supports:

- a compact key list with explicit **New key**, **Open in tester**, and overflow actions
- client credential management with explicit reveal/copy controls
- per-key model, token, effort, temperature, and rate-limit settings
- enable/disable and delete actions
- separate key enablement and model runtime status; an enabled key does not claim that its model works
- automatic and manual bounded model checks that do not send inference requests
- capability-based start/stop controls for local Ollama models and an authenticated macOS Apfel service controller for Docker deployments
- responsive **Keys**, **Tester**, and **Operations** navigation
- connection tests using the selected key and model through **Run test**
- a visible **Test case** selector with a connection smoke, contract-generated semantic cases, and editable custom messages
- a separate read-only **Operations** page whose **Sent as** column maps semantic operation IDs to keyboard application request IDs
- diagnostics for status, latency, selected key, request shape, and failure classification

Model checks use provider metadata only: Ollama catalog/loaded-model APIs or Apfel `/health`. Labels such as **Not loaded, loads on first use**, **Cloud, not tested**, or **On-device, ready** therefore do not prove credentials, entitlement, billing, network egress, response quality, or live inference. Use **Open in tester**, then **Run test**, when that stronger proof is needed; the test can consume provider tokens or incur cost.

`POST /admin/models/status` accepts `{ "models": ["model-id"] }` and returns status records with `inferencePerformed: false`. `POST /admin/models/start` and `POST /admin/models/stop` accept only `{ "model": "model-id" }`. They never accept a command, executable, arguments, environment, or host from the request.

Local Ollama model start uses the documented empty `/api/generate` preload request with a 30-second timeout and five-minute keep-alive; Stop model uses the documented empty request with `keep_alive: 0` to unload it and release memory. These controls are available for plain HTTP loopback and Docker's `host.docker.internal` target; no prompt is sent. Ollama cloud models are never loaded or unloaded.

Starting a stopped host service is disabled by default. To enable fixed loopback service start for a gateway process running directly on the same host, configure:

```json
{
  "ollamaHost": "http://127.0.0.1:11434",
  "apfelHost": "http://127.0.0.1:11435",
  "allowLocalServiceStart": true
}
```

The gateway still refuses model mutation for arbitrary HTTPS, remote, or path-based targets. It launches only the fixed `ollama serve` or `apfel --serve` command without a shell, does not pass gateway secrets to the child process, coalesces duplicate model controls, and stops waiting after bounded requests.

For a Docker gateway to start and stop Apfel on its macOS host, run the repository's authenticated loopback controller on the Mac and configure its exact origin:

```json
{
  "apfelHost": "http://host.docker.internal:11435",
  "modelServiceControllerUrl": "http://host.docker.internal:18777"
}
```

```bash
MODEL_SERVICE_CONTROL_TOKEN_FILE=/protected/model-control-token \
  npm run start:model-controller
```

Mount the same mode-`0600` token file read-only into the gateway and set `MODEL_SERVICE_CONTROL_TOKEN_FILE` to its container path. The controller binds only to `127.0.0.1`, requires the bearer token, and exposes only fixed Apfel Homebrew service start/stop routes. It never accepts a command, executable, arguments, environment, provider name, or host from the admin request. Configure Homebrew's Apfel service environment (for example `APFEL_PORT=11435`) before using Start Apfel when Ollama owns port 11434.

Apfel service transitions remain bounded but may take up to 30 seconds end to end so a freshly loaded Apple model has time to shut down gracefully. The UI reports a safe failure if Homebrew does not complete within that limit; it never retries indefinitely.

Model status uses a common setup diagnostic with a stable code, concise message, and ordered recovery steps. After **Refresh status**, the key's action menu displays available recovery steps with the affected model. Apfel distinguishes unsupported OS/architecture, missing Homebrew, missing Apfel, missing controller configuration, and an unreachable controller. Setup commands are advisory and are never executed automatically by an admin status request.

### 3. Admin API Endpoints

All admin endpoints require authentication via JWT token.

#### Login

```bash
curl -X POST http://localhost:8080/admin/login \
  -H "Content-Type: application/json" \
  -d '{"username": "admin", "password": "your-strong-admin-password"}'

# Response:
# {
#   "token": "eyJhb...",
#   "expiresIn": 86400
# }
```

#### Create API Key

```bash
TOKEN="your-jwt-token-from-login"

curl -X POST http://localhost:8080/admin/keys \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "iOS App",
    "owner": "john@example.com",
    "description": "Production iOS keyboard",
    "rateLimitConfig": {
      "requestsPerMinute": 30,
      "burstAllowance": 10
    },
    "features": {
      "suggestions": true,
      "customActions": [
        {
          "id": "translate",
          "label": "Translate to Arabic",
          "prompt": "Translate the following text to Arabic:"
        }
      ]
    },
    "modelConfig": {
      "model": "gemma4:latest",
      "maxTokens": 100,
      "temperature": 0.7
    }
  }'

# Response:
# {
#   "id": "key_a1b2c3d4",
#   "key": "sk-a1b2c3d4e5f6...",
#   "name": "iOS App",
#   ...
# }
```

#### List All Keys

```bash
curl http://localhost:8080/admin/keys \
  -H "Authorization: Bearer $TOKEN"
```

#### Get Specific Key

```bash
curl http://localhost:8080/admin/keys/key_a1b2c3d4 \
  -H "Authorization: Bearer $TOKEN"
```

#### Update Key

```bash
curl -X PATCH http://localhost:8080/admin/keys/key_a1b2c3d4 \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "enabled": false,
    "rateLimitConfig": {
      "requestsPerMinute": 60,
      "burstAllowance": 20
    }
  }'
```

#### Delete Key

```bash
curl -X DELETE http://localhost:8080/admin/keys/key_a1b2c3d4 \
  -H "Authorization: Bearer $TOKEN"
```

### 4. Per-Client Configuration

Each API key can have custom configuration:

**Rate Limiting:**
- `requestsPerMinute`: Max requests per minute
- `burstAllowance`: Extra requests allowed in bursts

**Features:**
- `suggestions`: Enable/disable AI suggestions
- `customActions`: Client-specific actions (e.g., translate, formal tone)

**Model Config:**
- `model`: Default LLM model for this client
- `maxTokens`: Maximum response length
- `effort`: Optional reasoning-effort hint (`low`, `medium`, or `high`) for compatible backends
- `temperature`: Response creativity (0.0-1.0)

**Compatibility Profile:**
- `compatibilityProfile`: Optional per-key response profile. The only supported value is
  `universal-ai-connector`; leave it unset for normal additive OpenAI-compatible pass-through.

The Universal AI Connector profile supports older clients that reject additive reasoning metadata. It removes `reasoning`, `reasoning_content`,
and `reasoning_details` from assistant messages and streaming deltas without merging them into
visible content. Every key requires the response model to equal the exact requested model.
The only model-identity normalization applies when a requested Ollama alias has one terminal
`:cloud` or `-cloud` routing marker, the remaining base does not end in either marker, and the
upstream reports exactly that base: the gateway restores the exact requested alias. Every streaming
chunk is checked before it can be returned or omitted. All other response-model differences fail
closed with a generic error that does not echo either identity. Ordinary keys retain reasoning
metadata. Successful non-streaming plain-text responses require exactly one assistant choice with
nonblank string content and `finish_reason: "stop"` or `"length"`. Token-limited responses retain
their content and `"length"` marker with HTTP 200; clients must check that marker before treating
an answer as complete or parsing structured content. Empty or otherwise unusable upstream results
return HTTP 502. The gateway does not retry inference or increase the caller's token budget.

The profile also rejects `response_format.type: "json_schema"` before contacting the backend
because it does not claim JSON Schema enforcement. Prefer assigning connector keys to a
non-reasoning model/provider with real JSON Schema support. See
[the compatibility contract](docs/OPENAI_COMPATIBILITY.md#universal-ai-connector-profile).

## Open Keyboard integration

LLM Gateway is designed to pair with Open Keyboard as its self-hosted backend:

- `GET /health` for connection checks.
- `GET /v1/models` for model discovery.
- `POST /v1/chat/completions` for grammar, rewrite, summarize, translate, and continuation actions.
- Bearer API keys created through the gateway admin UI/API.

Open Keyboard owns its operation-specific prompts and response parsing. A structured request uses
ordinary client-provided messages and can ask a compatible backend for JSON mode:

```json
{
  "model": "gemma4:latest",
  "operation": "fix_grammar",
  "input_text": "i has a apple",
  "messages": [
    {"role": "system", "content": "Client-owned JSON contract and safety rules"},
    {"role": "user", "content": "Client-owned fix_grammar instructions and input text"}
  ],
  "response_format": {"type": "json_object"},
  "stream": false
}
```

`operation` and `input_text` remain optional additive metadata for deployed-client compatibility, but
the gateway does not interpret them. It requires the standard `model` and `messages` fields, forwards
the client message array unchanged, and does not add system/user messages or rewrite assistant
content. `response_format` support is backend-dependent. Open Keyboard validates and parses the
assistant content; the gateway only validates the generic outer Chat Completions envelope.

More detail:

```text
docs/OPEN_KEYBOARD_CLIENT.md
```

## API Usage

Use the client base URL `https://host/v1`. The tested compatibility surface is `GET /v1/models` plus non-streaming and streaming `POST /v1/chat/completions`; see [the precise compatibility contract](docs/OPENAI_COMPATIBILITY.md). Other `/v1/*` routes may remain proxied for backward compatibility but are not covered by the OpenAI compatibility claim. `/v1/responses` is experimental pass-through behavior.

### Error responses

Every gateway-generated non-2xx JSON response uses the OpenAI-style nested error envelope with a stable code; see [Error responses](docs/OPENAI_COMPATIBILITY.md#errors).

```json
{ "error": { "message": "Missing Authorization header", "type": "authentication_error", "code": "missing_authorization" } }
```

```json
{ "error": { "message": "Rate limit exceeded", "type": "rate_limit_error", "code": "rate_limit_exceeded" }, "retryAfter": 2, "limit": 10, "remaining": 0 }
```

```json
{ "error": { "message": "Upstream model request failed.", "type": "server_error", "code": "upstream_error" }, "upstreamStatus": 500 }
```

| Code | Meaning |
|---|---|
| `missing_authorization` | The gateway API-key Authorization header is missing. |
| `invalid_authorization_format` | The API-key Authorization header is not in Bearer format. |
| `invalid_api_key` | The gateway API key is invalid or disabled. |
| `rate_limit_exceeded` | The API key's request limit has been exceeded. |
| `upstream_unreachable` | The configured model backend could not be reached or queried. |
| `upstream_timeout` | The model backend request timed out. |
| `upstream_error` | The model backend returned a non-success or invalid protocol response. |
| `model_not_allowed` | The requested model is outside the API key's allowlist. |
| `unsupported_response_format` | The selected compatibility profile cannot faithfully provide the requested response format. |
| `invalid_request` | The Chat Completions request does not satisfy the documented JSON contract. |
| `invalid_upstream_response` | A successful upstream response did not satisfy the guaranteed non-streaming contract, including any disallowed response-model mismatch for any key. |
| `invalid_stream` | The upstream stream had an unsupported content type, event, chunk, order, or termination, or a disallowed response-model mismatch for any key. |
| `request_cancelled` | The client cancelled the request and the gateway aborted the upstream request. |

**Health check (no auth):**
```bash
curl http://localhost:8080/health
```

**List models:**
```bash
curl http://localhost:8080/v1/models \
  -H "Authorization: Bearer sk-your-key"
```

**Chat completion:**
```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemma4:26b-a4b-it-q4_K_M",
    "messages": [{"role": "user", "content": "Hello!"}],
    "stream": false
  }'
```

**Streaming:**
```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer sk-your-key" \
  -H "Content-Type: application/json" \
  -d '{"model": "gemma4:26b-a4b-it-q4_K_M", "messages": [{"role": "user", "content": "Count to 5"}], "stream": true}'
```

## Testing

Use Node 24 LTS for production-equivalent work; Node 22 is the supported compatibility lane. Install from the committed lockfile with `npm ci`.

```bash
npm test                    # run unit/integration tests once
npm run build               # TypeScript compile
npm run check:hygiene       # policy, secrets, syntax, whitespace
npm run check:quick         # hygiene + tests + build
npm run check:full          # quick + Docker build/runtime smoke
./scripts/install-hooks.sh  # enable committed pre-commit/pre-push gates
npm run test:watch          # watch mode
```

The Docker smoke expects the safe fixture backend to be disconnected. It proves image startup, `/health`, and `/ui`, not a real Ollama or Apfel model call. See `docs/DEVELOPMENT_WORKFLOW.md` for proof boundaries and `.github/CI-CD-SETUP.md` for the pull-request workflow.

Ordinary documentation can use hygiene when the complete diff is classified by trusted base policy; workflow, setup, contract, source and dependency changes retain Full. See [verification selection](docs/DEVELOPMENT_WORKFLOW.md#trusted-proportional-deterministic-checks) and [advisory Code Review and security review](docs/CODE_REVIEW_SECURITY.md). Repository guidance does not activate account services.

Browser/API end-to-end checks are now part of Full and CI. Install Chromium once with `npx playwright install chromium`, then run `./scripts/check-e2e.sh`. They use disposable gateway state and fixture upstreams. For observed UI acceptance, follow [the browser walkthrough](docs/BROWSER_SMOKE_PLAN.md). For the secure local profile, exact-head live gate and distinct proof limits, see [Development Workflow](docs/DEVELOPMENT_WORKFLOW.md). User-facing work uses the product-copy and UI-audit skills before verification.

## Docker Commands

```bash
docker compose up -d        # start
docker compose down         # stop
docker compose logs -f      # follow logs
docker compose build        # rebuild after code changes
```

The optional `config.json` field `bindAddress` accepts an IPv4 or IPv6 address. Omit it for the existing all-interface listener; local browser/live verification sets `127.0.0.1` to keep disposable credentials on loopback.
