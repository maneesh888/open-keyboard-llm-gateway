# Gateway deployment

The repository has two named runtime environments. They are locations and lifecycle types, not provider modes:

| Environment | Runtime | Existing endpoint | Deployable unit |
| --- | --- | --- | --- |
| `mac-staging` | Isolated local Docker container `llm-gateway-staging` | `http://127.0.0.1:8882` | OCI image tagged `llm-gateway:git-<full-revision>` |
| `oneplus7t-production` | Native Node 24 bundle managed by OpenRC | `http://192.168.1.130:8880` | Revision-labelled `app/` release archive |

Ollama and Apfel remain provider routes inside a deployment. They are not deployment environments.

## Safety boundary

`scripts/deploy-gateway.mjs` is plan-only unless `--apply` and an exact `<environment>:<full-revision>` confirmation are both supplied. Creating or merging a change does not authorize a deployment. Run apply only after the repository owner separately authorizes that exact target and revision. The script deploys one target per invocation and never changes Cloudflare, DNS, GitHub Environments, credentials, provider data, or the other target.

The normal route still requires every revision to be a full commit on `origin/main`. An explicit branch-test route is available only for `mac-staging`; it does not relax the production route. The script emits only sanitized booleans, revisions, source policy, target names, and rollback state. It does not print container environment values, mount sources, credentials, request bodies, or gateway responses.

Inspect a target without changing it:

```sh
npm run deploy:gateway -- \
  --environment mac-staging \
  --revision <full-origin-main-sha>
```

## Mac Docker target

Builds are allowed only from a clean checkout whose `HEAD` and pinned semantic-contract gitlink match the requested revision. The image uses the full revision tag and OCI revision label. If that tag already exists, the script refuses to replace it when its label differs.

Apply form, after separate exact authorization:

```sh
npm run deploy:gateway -- \
  --environment mac-staging \
  --revision <full-origin-main-sha> \
  --build \
  --apply \
  --confirm mac-staging:<full-origin-main-sha>
```

The script obtains a deployment lock, holds the inspected container configuration only in process memory, stops and removes the existing container by immutable ID, and creates the candidate with that inspected configuration while changing only the image and revision label. This retains bind mounts—including existing config and secret mounts—ports, environment, restart policy, network, security options, command, user, and health check without printing them. Preflight fails closed before stopping the container if it finds a non-bind mount, multiple network attachments, aliases, links, driver options, static IPAM, or another network shape that the clone route does not preserve exactly.

The candidate must become healthy, return HTTP 200 from `/health` and `/ui`, return HTTP 401 from unauthenticated `/v1/models`, and expose the exact same mount set. After mutation begins, failure retires the old immutable container ID and any candidate, then automatically re-creates the previous revision from its inspected immutable image ID and preserved configuration before verifying the restored endpoints. Because recovery uses a new container ID, a late stop or rename aimed at a retired ID cannot affect the restored gateway. Success emits the verified previous revision and immutable image ID for an explicit later rollback; it does not retain a stopped duplicate container.

An already-built image may be selected with `--image`; its OCI revision label must exactly match `--revision`.

### Test an unmerged branch on Mac staging

Use this route only for an unmerged branch whose reviewed application baseline and final deployable commit both descend from the current `origin/main`. It fetches `origin/main` immediately before checking ancestry and reports that exact tip. It requires `--build`, rejects `--image` and any pre-existing candidate image tag, verifies the exact clean checkout and pinned semantic-contract gitlink, builds from temporary archives of the exact gateway and submodule commits, captures Docker's build-produced immutable image ID, and refuses a revision that is already on `origin/main`. The separate confirmation binds the staging target, final build SHA, and reviewed application baseline SHA:

```sh
npm run deploy:gateway -- \
  --environment mac-staging \
  --revision <full-final-branch-sha> \
  --source-baseline <full-reviewed-application-sha> \
  --staging-branch-test \
  --build \
  --apply \
  --confirm mac-staging:branch-test:<full-final-branch-sha>:<full-reviewed-application-sha>
```

The route pins the selected local Unix-socket Docker daemon before inspection, clears any competing Docker-context selection, and uses the pinned host for every subsequent Docker operation. It fails closed unless the staging container is exactly `llm-gateway-staging`, exposes only container port 8080, disables Docker's publish-all option, and actually publishes only that port to `127.0.0.1:8882`. If staging does not yet exist, the route first proves port 8882 has no Docker publisher or other listener, then reads the `llm-gateway` container on `127.0.0.1:8880` only as a configuration template. It copies the three configuration files into a private staging-owned directory, generates staging-only API keys and a distinct JWT signing secret, disables production model-service control, omits the production controller-token mount, and changes the container identity and loopback host port without stopping or removing the template. It binds destructive operations only to the staging container ID and gives the candidate a unique deployment identity for safe recovery. Branch-test entry also requires the existing staging or bootstrap-template image's embedded revision to be on `origin/main`; rollback evidence retains that image's immutable ID without depending on a mutable tag. It cannot target `oneplus7t-production`. The normal `origin/main` rule and confirmation remain unchanged for every production deployment.

To roll back a successful branch test, redeploy the previous immutable `origin/main` image through the normal Mac route. Use the exact `rollbackRevision` and `rollbackImageId` emitted by the successful branch deployment; do not resolve a mutable tag again. The same preflight, health checks, and automatic failed-candidate rollback apply:

```sh
npm run deploy:gateway -- \
  --environment mac-staging \
  --revision <rollbackRevision> \
  --image <rollbackImageId> \
  --apply \
  --confirm mac-staging:<rollbackRevision>
```

`http://127.0.0.1:8882` is the deployment target. The production-bound `llm-gateway` container on port 8880 is never a staging mutation target. A public hostname is separate routing evidence: verify its tunnel mapping before calling it staging, and never infer that this script changes Cloudflare or DNS.

## OnePlus 7T target

The phone cannot safely use normal Docker on its current kernel. Its deployable unit is therefore an immutable release archive, not an OCI image. The archive must contain:

```text
app/RELEASE.json
app/package.json
app/dist/index.js
...the complete production app bundle...
```

`RELEASE.json` must name the exact `git_revision` and target `existing phone Linux arm64 Node 24 runtime`. If the installed app contains `KEEPALIVE_OVERRIDE.json`, the candidate must contain a byte-identical marker; otherwise deployment fails before the service is stopped. The bundle preparation process must also include the documented phone-specific runtime changes represented by that marker.

Plan with pinned SSH evidence and an artifact:

```sh
npm run deploy:gateway -- \
  --environment oneplus7t-production \
  --revision <full-origin-main-sha> \
  --artifact /absolute/private/path/llm-gateway-phone-<full-origin-main-sha>.tar.gz \
  --ssh-identity /absolute/private/path/server-ssh-key \
  --known-hosts /absolute/private/path/known_hosts
```

After separate exact authorization, append:

```sh
  --apply \
  --confirm oneplus7t-production:<full-origin-main-sha>
```

Apply requires an interactive terminal for the phone's existing `sudo` authentication. The password is entered directly into the remote prompt and is never accepted as an argument, environment variable, file, or log value. The release archive contains no `/etc/oneplus-llm` data or credentials.

The privileged phone installer verifies the artifact digest and safe archive paths, obtains a remote lock, fingerprints `/etc/oneplus-llm` without printing it, retains the current app as a revision-labelled rollback bundle, replaces only `/opt/oneplus-llm/app`, and restarts only `oneplus-llm`. It requires HTTP 200 from `/health` and `/ui`, HTTP 401 from unauthenticated `/v1/models`, and an unchanged configuration fingerprint. Any failure after the swap automatically stops the candidate, restores the previous app, restarts the service, and verifies old health. A successful deployment retains the previous bundle for an explicit later rollback.

## Evidence limits

These checks prove deployment mechanics, health, UI serving, and the unauthenticated API boundary. They do not prove real Ollama/Apfel inference, semantic quality, public tunnel routing, OpenKeyboard behavior, or long-run phone thermal/memory behavior. Run the repository's separately classified exact-head verification before deployment, and authorize any live provider, public route, credential, or device change separately.
