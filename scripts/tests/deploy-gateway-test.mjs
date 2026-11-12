import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  TARGETS,
  buildMacStagingSnapshot,
  buildContainerCreateBody,
  buildNestedGitEnvironment,
  buildPinnedDockerEnvironment,
  classifyDeploymentOwnership,
  compareMounts,
  createDockerBuildContext,
  deploymentConfirmation,
  installInterruptionHandlers,
  isolateStagingConfiguration,
  materializeStagingMountFiles,
  parseArgs,
  runMacSwapTransaction,
  sanitizedEvidence,
  validateCloneableDockerConfiguration,
  validateDockerEndpoint,
  validateExistingCandidateImage,
  validateMacStagingTarget,
  validatePhoneReleaseMetadata,
  validateRollbackImageMetadata,
  validateStagingBranchAncestry,
} from '../deploy-gateway.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SHA = 'a'.repeat(40);

test('deployment targets are environments, not backend modes', () => {
  assert.deepEqual(Object.keys(TARGETS), ['mac-staging', 'oneplus7t-production']);
  assert.equal(TARGETS['mac-staging'].kind, 'docker');
  assert.equal(TARGETS['mac-staging'].container, 'llm-gateway-staging');
  assert.equal(TARGETS['mac-staging'].baseUrl, 'http://127.0.0.1:8882');
  assert.equal(TARGETS['mac-staging'].templateContainer, 'llm-gateway');
  assert.equal(TARGETS['oneplus7t-production'].kind, 'phone');
});

test('apply requires one environment and exact environment/revision confirmation', () => {
  assert.throws(() => parseArgs(['--revision', SHA]), /environment/);
  for (const prototypeName of ['constructor', 'toString', '__proto__']) {
    assert.throws(() => parseArgs(['--environment', prototypeName, '--revision', SHA]), /environment/);
  }
  assert.throws(() => parseArgs(['--environment', 'mac-staging', '--revision', SHA, '--apply']), /confirm/);
  const parsed = parseArgs([
    '--environment', 'mac-staging', '--revision', SHA, '--apply', '--confirm', `mac-staging:${SHA}`,
  ]);
  assert.equal(parsed.apply, true);
  assert.throws(() => parseArgs([
    '--environment', 'oneplus7t-production', '--revision', SHA, '--apply',
    '--confirm', `oneplus7t-production:${SHA}`,
  ]), /artifact/);
});

test('branch-test deployment requires an exact reviewed baseline and distinct confirmation', () => {
  const baseline = 'b'.repeat(40);
  const confirmation = `mac-staging:branch-test:${SHA}:${baseline}`;
  for (const incomplete of [
    ['--environment', 'mac-staging', '--revision', SHA, '--staging-branch-test'],
    ['--environment', 'mac-staging', '--revision', SHA, '--staging-branch-test', '--build'],
    ['--environment', 'mac-staging', '--revision', SHA, '--source-baseline', baseline],
  ]) assert.throws(() => parseArgs(incomplete));
  assert.throws(() => parseArgs([
    '--environment', 'oneplus7t-production', '--revision', SHA, '--staging-branch-test', '--build',
    '--source-baseline', baseline,
  ]), /only valid for mac-staging/);
  assert.throws(() => parseArgs([
    '--environment', 'mac-staging', '--revision', SHA, '--staging-branch-test', '--build',
    '--source-baseline', baseline, '--image', 'llm-gateway:unsafe',
  ]), /does not accept --image/);
  assert.throws(() => parseArgs([
    '--environment', 'mac-staging', '--revision', SHA, '--staging-branch-test', '--build',
    '--source-baseline', baseline, '--apply', '--confirm', `mac-staging:${SHA}`,
  ]), /branch-test/);
  const parsed = parseArgs([
    '--environment', 'mac-staging', '--revision', SHA, '--staging-branch-test', '--build',
    '--source-baseline', baseline, '--apply', '--confirm', confirmation,
  ]);
  assert.equal(parsed.stagingBranchTest, true);
  assert.equal(parsed.sourceBaseline, baseline);
  assert.equal(deploymentConfirmation(parsed), confirmation);
});

test('branch-test ancestry binds current main, reviewed source baseline, and unmerged revision', () => {
  const baseline = 'b'.repeat(40);
  const originMainRevision = 'c'.repeat(40);
  const relationships = new Set([`${originMainRevision}>${baseline}`, `${baseline}>${SHA}`]);
  assert.equal(validateStagingBranchAncestry({
    revision: SHA,
    sourceBaseline: baseline,
    originMainRevision,
    isAncestor: (ancestor, descendant) => relationships.has(`${ancestor}>${descendant}`),
  }), true);
  assert.throws(() => validateStagingBranchAncestry({
    revision: SHA, sourceBaseline: baseline, originMainRevision: 'invalid', isAncestor: () => false,
  }), /invalid/);
  assert.throws(() => validateStagingBranchAncestry({
    revision: SHA, sourceBaseline: baseline, originMainRevision, isAncestor: () => false,
  }), /baseline/);
  assert.throws(() => validateStagingBranchAncestry({
    revision: SHA,
    sourceBaseline: baseline,
    originMainRevision,
    isAncestor: (ancestor, descendant) => ancestor === originMainRevision && descendant === baseline,
  }), /does not contain/);
  assert.throws(() => validateStagingBranchAncestry({
    revision: SHA, sourceBaseline: baseline, originMainRevision, isAncestor: () => true,
  }), /already on origin\/main/);
});

test('Docker clone preflight accepts the discovered simple bridge and bind-mount shape', () => {
  assert.equal(validateCloneableDockerConfiguration({
    Mounts: [{ Type: 'bind', Destination: '/app/config/config.json', RW: false }],
    HostConfig: { NetworkMode: 'bridge' },
    NetworkSettings: { Networks: { bridge: { Aliases: null, Links: null, DriverOpts: null, IPAMConfig: null } } },
  }), true);
});

test('Docker clone preflight fails closed on anonymous volumes and extra/aliased networks', () => {
  assert.throws(() => validateCloneableDockerConfiguration({
    Mounts: [{ Type: 'volume', Destination: '/data', RW: true }],
    HostConfig: { NetworkMode: 'bridge' },
    NetworkSettings: { Networks: { bridge: {} } },
  }), /non-bind mount/);
  assert.throws(() => validateCloneableDockerConfiguration({
    Mounts: [],
    HostConfig: { NetworkMode: 'bridge' },
    NetworkSettings: { Networks: { bridge: {}, extra: {} } },
  }), /exactly one/);
  assert.throws(() => validateCloneableDockerConfiguration({
    Mounts: [],
    HostConfig: { NetworkMode: 'bridge' },
    NetworkSettings: { Networks: { bridge: { Aliases: ['gateway'] } } },
  }), /aliases/);
  assert.throws(() => validateCloneableDockerConfiguration({
    Mounts: [],
    HostConfig: { AutoRemove: true, NetworkMode: 'bridge' },
    NetworkSettings: { Networks: { bridge: {} } },
  }), /automatic removal/);
});

test('mac-staging target validation accepts only the named loopback port mapping', () => {
  const inspect = {
    Id: 'd'.repeat(64),
    Name: '/llm-gateway-staging',
    Config: { ExposedPorts: { '8080/tcp': {} } },
    HostConfig: {
      PublishAllPorts: false,
      PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8882' }] },
    },
    NetworkSettings: { Ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8882' }] } },
  };
  assert.equal(validateMacStagingTarget(inspect, TARGETS['mac-staging']), true);
  assert.throws(() => validateMacStagingTarget({
    ...inspect,
    HostConfig: { PortBindings: { '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '8882' }] } },
  }, TARGETS['mac-staging']), /127\.0\.0\.1/);
  assert.throws(() => validateMacStagingTarget({ ...inspect, Name: '/different' }, TARGETS['mac-staging']), /identity/);
  assert.throws(() => validateMacStagingTarget({
    ...inspect, HostConfig: { ...inspect.HostConfig, PublishAllPorts: true },
  }, TARGETS['mac-staging']), /publish all/);
  assert.throws(() => validateMacStagingTarget({
    ...inspect, NetworkSettings: { Ports: { '8080/tcp': [{ HostIp: '0.0.0.0', HostPort: '8882' }] } },
  }, TARGETS['mac-staging']), /actual gateway port/);
  assert.throws(() => validateMacStagingTarget({
    ...inspect, Config: { ExposedPorts: { '8080/tcp': {}, '9000/tcp': {} } },
  }, TARGETS['mac-staging']), /expose only/);
  assert.throws(() => validateMacStagingTarget(inspect, TARGETS['oneplus7t-production']), /approved loopback/);
});

test('Mac staging bootstrap snapshot changes only container identity and loopback port', () => {
  const template = {
    Name: '/llm-gateway',
    Config: { Env: ['FIXTURE=value'], ExposedPorts: { '8080/tcp': {} } },
    HostConfig: {
      NetworkMode: 'bridge',
      PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8880' }] },
    },
    NetworkSettings: {
      Ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8880' }] },
      Networks: { bridge: {} },
    },
    Mounts: [{ Type: 'bind', Source: '/fixture', Destination: '/app/config/config.json', RW: false }],
  };
  template.Mounts.push({
    Type: 'bind', Source: '/fixture-token', Destination: '/run/secrets/model-service-control-token', RW: false,
  });
  const snapshot = buildMacStagingSnapshot(template, TARGETS['mac-staging'], '/private/staging-fixture');
  assert.equal(snapshot.Name, '/llm-gateway-staging');
  assert.equal(snapshot.HostConfig.PortBindings['8080/tcp'][0].HostPort, '8882');
  assert.equal(snapshot.NetworkSettings.Ports['8080/tcp'][0].HostPort, '8882');
  assert.deepEqual(snapshot.Config, template.Config);
  assert.equal(snapshot.Mounts.length, 1);
  assert.equal(snapshot.Mounts[0].Source, '/private/staging-fixture/config.json');
  assert.equal(snapshot.Mounts.some(mount => mount.Destination === '/run/secrets/model-service-control-token'), false);
  assert.equal(template.HostConfig.PortBindings['8080/tcp'][0].HostPort, '8880');
});

test('Mac staging bootstrap rotates auth material and disables production model control', () => {
  const isolated = isolateStagingConfiguration({
    admin: { users: [], jwtSecret: 'production-jwt', sessionExpiryHours: 8 },
    keys: { keys: [{ id: 'production-id', key: 'production-key', name: 'Fixture', enabled: true }] },
    config: { port: 8080, ollamaHost: 'http://fixture', allowLocalServiceStart: true, modelServiceControllerUrl: 'http://controller' },
  });
  assert.notEqual(isolated.admin.jwtSecret, 'production-jwt');
  assert.notEqual(isolated.keys.keys[0].id, 'production-id');
  assert.notEqual(isolated.keys.keys[0].key, 'production-key');
  assert.equal(isolated.keys.keys[0].key.startsWith('sk-staging-'), true);
  assert.equal(isolated.config.allowLocalServiceStart, false);
  assert.equal(isolated.config.modelServiceControllerUrl, undefined);
});

function stagingTemplateFixture(root) {
  const source = path.join(root, 'production');
  mkdirSync(source, { mode: 0o700 });
  const values = {
    'admin.json': { users: [], jwtSecret: 'production-jwt', sessionExpiryHours: 8 },
    'config.json': {
      port: 8080, ollamaHost: 'http://fixture', allowLocalServiceStart: true,
      modelServiceControllerUrl: 'http://controller',
    },
    'keys.json': { keys: [{ id: 'production-id', key: 'production-key', name: 'Fixture', enabled: true }] },
    'model-service-control-token': 'production-controller-token',
  };
  const destinations = {
    'admin.json': '/app/config/admin.json',
    'config.json': '/app/config/config.json',
    'keys.json': '/app/config/keys.json',
    'model-service-control-token': '/run/secrets/model-service-control-token',
  };
  const Mounts = Object.entries(values).map(([file, value]) => {
    const sourceFile = path.join(source, file);
    writeFileSync(sourceFile, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return { Type: 'bind', Source: sourceFile, Destination: destinations[file], RW: file === 'keys.json' };
  });
  return { Mounts };
}

test('Mac staging materialization writes only sanitized state and refuses linked destinations', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gateway-staging-state-test-'));
  try {
    const template = stagingTemplateFixture(root);
    const state = path.join(root, 'state');
    materializeStagingMountFiles(template, state);
    const admin = JSON.parse(readFileSync(path.join(state, 'admin.json'), 'utf8'));
    const config = JSON.parse(readFileSync(path.join(state, 'config.json'), 'utf8'));
    const keys = JSON.parse(readFileSync(path.join(state, 'keys.json'), 'utf8'));
    assert.notEqual(admin.jwtSecret, 'production-jwt');
    assert.notEqual(keys.keys[0].id, 'production-id');
    assert.notEqual(keys.keys[0].key, 'production-key');
    assert.equal(config.allowLocalServiceStart, false);
    assert.equal(Object.hasOwn(config, 'modelServiceControllerUrl'), false);
    assert.equal(existsSync(path.join(state, 'model-service-control-token')), false);
    for (const file of ['admin.json', 'config.json', 'keys.json']) {
      const metadata = lstatSync(path.join(state, file));
      assert.equal(metadata.isSymbolicLink(), false);
      assert.equal(metadata.mode & 0o077, 0);
    }

    const linkedState = path.join(root, 'linked-state');
    symlinkSync(path.join(root, 'production'), linkedState, 'dir');
    assert.throws(() => materializeStagingMountFiles(template, linkedState), /EEXIST/);
    assert.equal(lstatSync(linkedState).isSymbolicLink(), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Mac staging materialization parses all production state before creating a destination', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'gateway-staging-parse-test-'));
  try {
    const template = stagingTemplateFixture(root);
    writeFileSync(template.Mounts.find(mount => mount.Destination === '/app/config/keys.json').Source, '{', { mode: 0o600 });
    const state = path.join(root, 'state');
    assert.throws(() => materializeStagingMountFiles(template, state), /JSON/);
    assert.equal(existsSync(state), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Mac bootstrap revalidation compares the production template, not isolated staging mounts', () => {
  const template = {
    Image: 'sha256:template',
    Mounts: [
      { Type: 'bind', Source: '/production/admin', Destination: '/app/config/admin.json', RW: false },
      { Type: 'bind', Source: '/production/config', Destination: '/app/config/config.json', RW: false },
      { Type: 'bind', Source: '/production/keys', Destination: '/app/config/keys.json', RW: true },
      { Type: 'bind', Source: '/production/token', Destination: '/run/secrets/model-service-control-token', RW: false },
    ],
    HostConfig: { PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8880' }] } },
    NetworkSettings: { Ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8880' }] } },
  };
  const staging = buildMacStagingSnapshot(template, TARGETS['mac-staging'], '/private/staging');
  assert.equal(compareMounts(template, structuredClone(template)), true);
  assert.equal(compareMounts(staging, template), false);
});

test('branch-test build refuses any pre-existing candidate image tag', () => {
  assert.throws(() => validateExistingCandidateImage({ stagingBranchTest: true, revision: SHA }, SHA), /prebuilt-image substitution/);
  assert.equal(validateExistingCandidateImage({ stagingBranchTest: false, revision: SHA }, SHA), true);
  assert.throws(() => validateExistingCandidateImage({ stagingBranchTest: false, revision: SHA }, 'b'.repeat(40)), /different revision/);
});

test('Docker daemon pinning accepts only a nonempty local Unix socket', () => {
  assert.equal(validateDockerEndpoint('unix:///private/var/run/docker.sock'), '/private/var/run/docker.sock');
  for (const endpoint of ['', 'unix://', 'tcp://127.0.0.1:2375', 'ssh://host']) {
    assert.throws(() => validateDockerEndpoint(endpoint), /local Unix-socket/);
  }
});

test('pinned Docker commands remove a competing context selection', () => {
  const environment = buildPinnedDockerEnvironment({
    DOCKER_CONTEXT: 'remote-context', DOCKER_HOST: 'ssh://remote', SAFE_VALUE: 'kept',
  }, 'unix:///private/var/run/docker.sock');
  assert.equal(Object.hasOwn(environment, 'DOCKER_CONTEXT'), false);
  assert.equal(environment.DOCKER_HOST, 'unix:///private/var/run/docker.sock');
  assert.equal(environment.SAFE_VALUE, 'kept');
});

test('nested Git commands remove hook repository-selection variables', () => {
  const environment = buildNestedGitEnvironment({
    GIT_DIR: '/wrong/git-dir', GIT_INDEX_FILE: '/wrong/index', GIT_PREFIX: 'wrong', SAFE_VALUE: 'kept',
  });
  assert.equal(Object.hasOwn(environment, 'GIT_DIR'), false);
  assert.equal(Object.hasOwn(environment, 'GIT_INDEX_FILE'), false);
  assert.equal(Object.hasOwn(environment, 'GIT_PREFIX'), false);
  assert.equal(environment.SAFE_VALUE, 'kept');
});

test('Docker build context contains only archived commit and pinned submodule files', () => {
  const revision = execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], {
    encoding: 'utf8', env: buildNestedGitEnvironment(process.env),
  }).trim();
  const context = createDockerBuildContext(revision);
  try {
    assert.equal(existsSync(path.join(context.directory, 'Dockerfile')), true);
    assert.equal(existsSync(path.join(context.directory, 'Vendor/semantic-prompt-contract/package.json')), true);
    assert.equal(existsSync(path.join(context.directory, 'public/admin/reports/proof.json')), false);
    assert.equal(existsSync(path.join(context.directory, 'Vendor/semantic-prompt-contract/node_modules')), false);
  } finally {
    context.cleanup();
  }
});

test('branch-test preflight requires a main-backed rollback identity for the running image', () => {
  const previousRevision = 'b'.repeat(40);
  const metadata = {
    previousRevision,
    containerImageId: 'sha256:running',
    imageRevision: previousRevision,
    imageId: 'sha256:running',
    requireMainAncestor: true,
    isMainAncestor: () => true,
  };
  assert.equal(validateRollbackImageMetadata(metadata), previousRevision);
  assert.throws(() => validateRollbackImageMetadata({ ...metadata, previousRevision: 'unknown' }), /missing or invalid/);
  assert.throws(() => validateRollbackImageMetadata({ ...metadata, isMainAncestor: () => false }), /restore main/);
  assert.throws(() => validateRollbackImageMetadata({ ...metadata, imageRevision: SHA }), /wrong revision/);
  assert.throws(() => validateRollbackImageMetadata({ ...metadata, imageId: 'sha256:other' }), /running image/);
  assert.equal(validateRollbackImageMetadata({
    ...metadata, requireMainAncestor: false, isMainAncestor: () => false,
  }), previousRevision);
});

test('container recreation changes only image and revision label while retaining runtime configuration', () => {
  const inspect = {
    Config: {
      Env: ['SECRET_VALUE=not-logged'],
      Cmd: ['node', 'dist/index.js'],
      Labels: { existing: 'kept', 'org.opencontainers.image.revision': 'old' },
      ExposedPorts: { '8080/tcp': {} },
    },
    HostConfig: {
      Binds: ['/private/config:/app/config:ro'],
      PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8880' }] },
      RestartPolicy: { Name: 'unless-stopped' },
      SecurityOpt: ['no-new-privileges'],
      NetworkMode: 'gateway-net',
    },
  };
  const body = buildContainerCreateBody(inspect, `llm-gateway:git-${SHA}`, SHA, 'deployment-fixture');
  assert.equal(body.Image, `llm-gateway:git-${SHA}`);
  assert.deepEqual(body.Env, inspect.Config.Env);
  assert.equal(body.HostConfig, inspect.HostConfig);
  assert.equal(body.Labels.existing, 'kept');
  assert.equal(body.Labels['org.opencontainers.image.revision'], SHA);
  assert.equal(body.Labels['app.llm-gateway.deployment-id'], 'deployment-fixture');
});

test('sanitized evidence contains no runtime configuration, mount paths, hosts, or secret values', () => {
  const evidence = sanitizedEvidence({
    environment: 'mac-staging', revision: SHA, outcome: 'deployed',
    sourcePolicy: 'staging-branch-test', sourceBaseline: 'b'.repeat(40),
    rollbackRevision: 'c'.repeat(40), rollbackImageId: 'sha256:immutable',
    rollbackContainer: 'llm-gateway.rollback.fixture',
    checks: { health: true, ui: true, unauthorizedModels: true, configurationPreserved: true },
  });
  const encoded = JSON.stringify(evidence);
  assert.equal(encoded.includes('/private/config'), false);
  assert.equal(encoded.includes('SECRET_VALUE'), false);
  assert.equal(encoded.includes('192.168.'), false);
  assert.equal(evidence.sourcePolicy, 'staging-branch-test');
  assert.equal(evidence.sourceBaseline, 'b'.repeat(40));
  assert.equal(evidence.rollbackRevision, 'c'.repeat(40));
  assert.equal(evidence.rollbackImageId, 'sha256:immutable');
  assert.equal(evidence.rollbackContainer, 'llm-gateway.rollback.fixture');
});

test('phone metadata is bound to exact revision and native target', () => {
  assert.equal(validatePhoneReleaseMetadata({
    git_revision: SHA,
    target: 'existing phone Linux arm64 Node 24 runtime',
  }, SHA), true);
  assert.throws(() => validatePhoneReleaseMetadata({ git_revision: 'b'.repeat(40), target: 'existing phone Linux arm64 Node 24 runtime' }, SHA));
});

test('phone installer preserves configuration, override, locking, checks, and rollback', () => {
  const installer = readFileSync(path.join(ROOT, 'scripts/deploy/phone-install.sh'), 'utf8');
  for (const required of [
    'mkdir "$lock_dir"',
    'config_fingerprint "$config_before"',
    'cmp -s "$config_before" "$config_after"',
    'cmp -s "$app_root/KEEPALIVE_OVERRIDE.json" "$candidate/KEEPALIVE_OVERRIDE.json"',
    'status_code "$base_url/health"',
    'status_code "$base_url/ui"',
    'status_code "$base_url/v1/models"',
    'rollback()',
    'mv "$backup" "$app_root"',
    'trap interrupted HUP INT TERM',
    "raise SystemExit('privileged archive mode')",
    "handle.extractall(root, filter='data')",
    "fail 'existing app could not be retained for rollback'",
  ]) assert.equal(installer.includes(required), true, `missing ${required}`);
});

test('Mac deploy path registers interruption rollback before swapping containers', () => {
  const deployer = readFileSync(path.join(ROOT, 'scripts/deploy-gateway.mjs'), 'utf8');
  assert.equal(deployer.includes('installInterruptionHandlers(process, interrupted)'), true);
  assert.equal(deployer.includes('detached: isolateChildSignals'), true);
  assert.equal(deployer.includes('beginMutation: () => { isolateChildSignals = true; }'), true);
  assert.equal(deployer.includes('endMutation: () => { isolateChildSignals = false; }'), true);
  assert.equal(deployer.includes("return 'recreated-previous-container'"), true);
  assert.equal(deployer.includes("['rename'"), false);
  assert.equal(deployer.includes("spawnSync('docker'"), false);
  assert.equal(deployer.includes('snapshot, candidateImage.imageId'), true);
  assert.equal(deployer.includes('createDockerBuildContext(options.revision)'), true);
  assert.equal(deployer.includes("'build', '--iidfile', iidFile"), true);
  assert.equal(deployer.includes("'--tag', image, '.'"), false);
  assert.equal(deployer.includes("['stop', '--time', '20', target.container]"), false);
  assert.equal(deployer.includes("['rm', '--force', target.container]"), false);
  assert.equal(deployer.includes("response.on('aborted'"), true);
  assert.equal(deployer.includes('deadline = setTimeout('), true);
  assert.equal(deployer.includes('dockerAbortController.abort()'), true);
  assert.equal(deployer.includes('attempt < 120'), true);
  assert.equal(deployer.includes("'--filter', `publish=${target.hostPort}`"), true);
  const preserveBeforeCreate = deployer.indexOf('if (bootstrap) preserveStagingState = true;');
  const candidateCreate = deployer.indexOf('candidateId = await createContainerFromSnapshot(');
  assert.equal(preserveBeforeCreate > 0 && preserveBeforeCreate < candidateCreate, true);
  assert.equal(deployer.includes('if (bootstrap) preserveStagingState = false;'), true);
  assert.equal(deployer.includes("spawnSync('/usr/sbin/lsof'"), true);
  assert.equal(deployer.includes("'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'"), true);
  assert.equal(deployer.includes('if (!options.stagingBranchTest)'), true);
});

test('interruption handlers remain installed across repeated signals until recovery finishes', () => {
  const target = new EventEmitter();
  const events = [];
  const cleanup = installInterruptionHandlers(target, signal => events.push(signal));
  target.emit('SIGINT', 'SIGINT');
  target.emit('SIGINT', 'SIGINT');
  target.emit('SIGTERM', 'SIGTERM');
  assert.deepEqual(events, ['SIGINT', 'SIGINT', 'SIGTERM']);
  assert.equal(target.listenerCount('SIGINT'), 1);
  cleanup();
  assert.equal(target.listenerCount('SIGINT'), 0);
  assert.equal(target.listenerCount('SIGTERM'), 0);
});

test('recovery ownership classification never removes a newly visible rollback container', () => {
  assert.equal(classifyDeploymentOwnership(
    { 'app.llm-gateway.deployment-id': 'candidate-id' }, 'candidate-id', 'rollback-id',
  ), 'candidate');
  assert.equal(classifyDeploymentOwnership(
    { 'app.llm-gateway.deployment-id': 'rollback-id' }, 'candidate-id', 'rollback-id',
  ), 'rollback');
  assert.equal(classifyDeploymentOwnership(
    { 'app.llm-gateway.deployment-id': 'someone-else' }, 'candidate-id', 'rollback-id',
  ), 'unrelated');
});

test('Mac transaction fault injection recreates the previous container from immutable state', async () => {
  const events = [];
  await assert.rejects(runMacSwapTransaction({
    beginMutation: () => events.push('begin-mutation'),
    endMutation: () => events.push('end-mutation'),
    stopPrevious: () => events.push('stop-previous'),
    removePrevious: () => events.push('remove-previous'),
    createCandidate: async () => events.push('create-candidate'),
    startCandidate: () => events.push('start-candidate'),
    waitForCandidate: () => events.push('wait-candidate'),
    verifyCandidate: () => { events.push('verify-candidate'); throw new Error('fixture health failure'); },
    removeCandidate: () => events.push('remove-candidate'),
    createPrevious: () => events.push('create-previous'),
    startPrevious: () => events.push('start-previous'),
    waitForPrevious: () => events.push('wait-previous'),
    verifyPrevious: () => events.push('verify-previous'),
  }), error => {
    assert.equal(error.rollback, 'recreated-previous-container');
    return true;
  });
  assert.deepEqual(events, [
    'begin-mutation', 'stop-previous', 'remove-previous', 'create-candidate', 'start-candidate',
    'wait-candidate', 'verify-candidate', 'remove-previous', 'remove-candidate', 'create-previous',
    'start-previous', 'wait-previous', 'verify-previous', 'end-mutation',
  ]);
});

test('failed Mac bootstrap removes its candidate and restores the original absent state', async () => {
  const events = [];
  await assert.rejects(runMacSwapTransaction({
    restorePrevious: false,
    beginMutation: () => events.push('begin-mutation'),
    endMutation: () => events.push('end-mutation'),
    stopPrevious: () => events.push('no-previous-to-stop'),
    removePrevious: () => events.push('no-previous-to-remove'),
    createCandidate: () => events.push('create-candidate'),
    startCandidate: () => { events.push('start-candidate'); throw new Error('fixture port race'); },
    removeCandidate: () => events.push('remove-candidate'),
    verifyAbsent: () => events.push('verify-absent'),
    createPrevious: () => events.push('unexpected-create-previous'),
  }), error => {
    assert.equal(error.rollback, 'removed-failed-bootstrap');
    return true;
  });
  assert.deepEqual(events, [
    'begin-mutation', 'no-previous-to-stop', 'no-previous-to-remove', 'create-candidate',
    'start-candidate', 'no-previous-to-remove', 'remove-candidate', 'verify-absent', 'end-mutation',
  ]);
});

test('ambiguous Mac bootstrap create remains unresolved and does not claim verified absence', async () => {
  const events = [];
  await assert.rejects(runMacSwapTransaction({
    restorePrevious: false,
    stopPrevious: () => events.push('no-previous-to-stop'),
    removePrevious: () => events.push('no-previous-to-remove'),
    createCandidate: () => { events.push('ambiguous-create'); throw new Error('fixture acknowledgement lost'); },
    removeCandidate: () => {
      events.push('reconcile-candidate');
      throw new Error('fixture candidate publication unresolved');
    },
    verifyAbsent: () => events.push('unexpected-verified-absent'),
    createPrevious: () => events.push('unexpected-create-previous'),
  }), error => {
    assert.equal(error.rollback, 'failed');
    return true;
  });
  assert.deepEqual(events, [
    'no-previous-to-stop', 'no-previous-to-remove', 'ambiguous-create',
    'no-previous-to-remove', 'reconcile-candidate',
  ]);
});

test('Mac lost stop acknowledgement retires the old ID before recreating the previous revision', async () => {
  const events = [];
  let oldExists = true;
  let restoredExists = false;
  await assert.rejects(runMacSwapTransaction({
    stopPrevious: () => { events.push('stop-accepted'); throw new Error('fixture acknowledgement lost'); },
    removePrevious: () => { oldExists = false; events.push('remove-old-id'); },
    createPrevious: () => { restoredExists = true; events.push('create-new-id'); },
    startPrevious: () => events.push('start-new-id'),
    waitForPrevious: () => assert.equal(restoredExists, true),
    verifyPrevious: () => {
      assert.equal(oldExists, false);
      assert.equal(restoredExists, true);
      events.push('verify-new-id');
    },
  }), error => {
    assert.equal(error.rollback, 'recreated-previous-container');
    return true;
  });
  assert.deepEqual(events, ['stop-accepted', 'remove-old-id', 'create-new-id', 'start-new-id', 'verify-new-id']);
});

test('Mac lost candidate-create acknowledgement removes late candidate before recreating previous', async () => {
  const events = [];
  await assert.rejects(runMacSwapTransaction({
    stopPrevious: () => events.push('stop-previous'),
    removePrevious: () => events.push('remove-previous'),
    createCandidate: () => { events.push('candidate-request'); throw new Error('fixture acknowledgement lost'); },
    removeCandidate: () => events.push('remove-late-candidate'),
    createPrevious: () => events.push('create-previous'),
    startPrevious: () => events.push('start-previous'),
    waitForPrevious: () => events.push('wait-previous'),
    verifyPrevious: () => events.push('verify-previous'),
  }), error => {
    assert.equal(error.rollback, 'recreated-previous-container');
    return true;
  });
  assert.deepEqual(events, [
    'stop-previous', 'remove-previous', 'candidate-request', 'remove-previous',
    'remove-late-candidate', 'create-previous', 'start-previous', 'wait-previous', 'verify-previous',
  ]);
});

test('Mac rejected pre-mutation revalidation does not start or stop the rejected container', async () => {
  const events = [];
  await assert.rejects(runMacSwapTransaction({
    preparePrevious: () => { events.push('prepare-rejected'); throw new Error('fixture target changed'); },
    stopPrevious: () => events.push('stop-previous'),
    startPrevious: () => events.push('start-previous'),
  }), error => {
    assert.equal(error.rollback, 'not-needed');
    return true;
  });
  assert.deepEqual(events, ['prepare-rejected']);
});

test('Mac interruption checkpoint recreates the previous container from the immutable image', async () => {
  const events = [];
  let checkpoints = 0;
  await assert.rejects(runMacSwapTransaction({
    checkInterruption: () => {
      checkpoints += 1;
      if (checkpoints === 7) {
        const error = new Error('fixture interruption');
        error.interrupted = true;
        throw error;
      }
    },
    beginMutation: () => events.push('begin-mutation'),
    endMutation: () => events.push('end-mutation'),
    stopPrevious: () => events.push('stop-previous'),
    removePrevious: () => events.push('remove-previous'),
    createCandidate: () => events.push('create-candidate'),
    startCandidate: () => events.push('start-candidate'),
    waitForCandidate: () => events.push('wait-candidate'),
    verifyCandidate: () => events.push('verify-candidate'),
    removeCandidate: () => events.push('remove-candidate'),
    createPrevious: () => events.push('create-previous'),
    startPrevious: () => events.push('start-previous'),
    waitForPrevious: () => events.push('wait-previous'),
    verifyPrevious: () => events.push('verify-previous'),
  }), error => {
    assert.equal(error.interrupted, true);
    assert.equal(error.rollback, 'recreated-previous-container');
    return true;
  });
  assert.deepEqual(events, [
    'begin-mutation', 'stop-previous', 'remove-previous', 'create-candidate', 'start-candidate',
    'wait-candidate', 'verify-candidate', 'remove-previous', 'remove-candidate', 'create-previous',
    'start-previous', 'wait-previous', 'verify-previous', 'end-mutation',
  ]);
});
