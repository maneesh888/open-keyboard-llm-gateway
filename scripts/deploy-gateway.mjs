#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const TARGETS = Object.freeze({
  'mac-staging': Object.freeze({
    kind: 'docker',
    container: 'llm-gateway-staging',
    imageRepository: 'llm-gateway',
    baseUrl: 'http://127.0.0.1:8882',
    hostPort: '8882',
    templateContainer: 'llm-gateway',
    templateBaseUrl: 'http://127.0.0.1:8880',
    templateHostPort: '8880',
  }),
  'oneplus7t-production': Object.freeze({
    kind: 'phone',
    sshTarget: 'server@192.168.1.130',
    hostKeyAlias: '172.16.42.1',
    baseUrl: 'http://192.168.1.130:8880',
    service: 'oneplus-llm',
  }),
});

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const FULL_SHA = /^[0-9a-f]{40}$/;
let pinnedDockerHost;
let isolateChildSignals = false;
const STAGING_STATE_DIRECTORY = path.join(os.homedir(), '.config', 'llm-gateway-staging');
const TEMPLATE_MOUNT_FILES = Object.freeze({
  '/app/config/admin.json': 'admin.json',
  '/app/config/config.json': 'config.json',
  '/app/config/keys.json': 'keys.json',
  '/run/secrets/model-service-control-token': 'model-service-control-token',
});
const STAGING_MOUNT_FILES = Object.freeze({
  '/app/config/admin.json': 'admin.json',
  '/app/config/config.json': 'config.json',
  '/app/config/keys.json': 'keys.json',
});

function usage() {
  return `Usage:
  node scripts/deploy-gateway.mjs --environment <name> --revision <full-sha> [options]

Environments:
  mac-staging             Isolated local Docker container on 127.0.0.1:8882
  oneplus7t-production    Native OpenRC bundle on server@192.168.1.130

The default is a read-only plan. Applying is deliberately separate:
  --apply --confirm <environment>:<full-sha>

Mac options:
  --image <reference>     Existing revision-labelled image
  --build                 Build llm-gateway:git-<full-sha> from an exact clean checkout
  --staging-branch-test   Build an unmerged descendant of origin/main for mac-staging only
  --source-baseline <sha> Reviewed application SHA contained in the branch-test revision

Phone options:
  --artifact <tar.gz>     Revision-labelled app bundle with app/RELEASE.json
  --ssh-identity <path>   Private SSH identity (path only; never copied)
  --known-hosts <path>    Pinned known_hosts file

No command here publishes an image, changes DNS/tunnels, or deploys both targets at once.`;
}

export function buildPinnedDockerEnvironment(source, dockerHost) {
  const environment = { ...source };
  delete environment.DOCKER_CONTEXT;
  environment.DOCKER_HOST = dockerHost;
  return environment;
}

export function buildNestedGitEnvironment(source) {
  const environment = { ...source };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_PREFIX',
  ]) delete environment[key];
  return environment;
}

export function parseArgs(argv) {
  const options = { apply: false, build: false, stagingBranchTest: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--apply') options.apply = true;
    else if (argument === '--build') options.build = true;
    else if (argument === '--staging-branch-test') options.stagingBranchTest = true;
    else if (argument === '--help' || argument === '-h') options.help = true;
    else if (['--environment', '--revision', '--source-baseline', '--confirm', '--image', '--artifact', '--ssh-identity', '--known-hosts'].includes(argument)) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${argument} requires a value.`);
      options[argument.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
      index += 1;
    } else throw new Error(`Unknown argument: ${argument}`);
  }
  if (options.help) return options;
  if (!Object.hasOwn(TARGETS, options.environment)) throw new Error('Select exactly one known --environment.');
  if (!FULL_SHA.test(options.revision || '')) throw new Error('--revision must be a full lowercase 40-character Git SHA.');
  if (options.stagingBranchTest) {
    if (options.environment !== 'mac-staging') throw new Error('--staging-branch-test is only valid for mac-staging.');
    if (!options.build) throw new Error('--staging-branch-test requires --build from the exact clean checkout.');
    if (options.image) throw new Error('--staging-branch-test does not accept --image.');
    if (!FULL_SHA.test(options.sourceBaseline || '')) {
      throw new Error('--staging-branch-test requires --source-baseline as a full lowercase 40-character Git SHA.');
    }
  } else if (options.sourceBaseline) {
    throw new Error('--source-baseline is accepted only with --staging-branch-test.');
  }
  const confirmation = deploymentConfirmation(options);
  if (options.apply && options.confirm !== confirmation) {
    throw new Error(`Apply requires --confirm ${confirmation}`);
  }
  if (!options.apply && options.confirm) throw new Error('--confirm is accepted only with --apply.');
  if (options.build && options.environment !== 'mac-staging') throw new Error('--build is only valid for mac-staging.');
  if (options.image && options.environment !== 'mac-staging') throw new Error('--image is only valid for mac-staging.');
  if (options.artifact && options.environment !== 'oneplus7t-production') throw new Error('--artifact is only valid for oneplus7t-production.');
  if (options.apply && options.environment === 'oneplus7t-production') {
    for (const required of ['artifact', 'sshIdentity', 'knownHosts']) {
      if (!options[required]) throw new Error(`Phone apply requires --${required.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)}.`);
    }
  }
  return options;
}

export function deploymentConfirmation(options) {
  if (options.stagingBranchTest) {
    return `${options.environment}:branch-test:${options.revision}:${options.sourceBaseline}`;
  }
  return `${options.environment}:${options.revision}`;
}

function run(command, args, options = {}) {
  const sourceEnvironment = options.env || process.env;
  let environment = { ...sourceEnvironment };
  if (command === 'docker' && pinnedDockerHost) {
    environment = buildPinnedDockerEnvironment(sourceEnvironment, pinnedDockerHost);
  } else if (command === 'git') {
    environment = buildNestedGitEnvironment(sourceEnvironment);
  }
  const result = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: options.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    env: environment,
    detached: isolateChildSignals,
  });
  if (result.error || result.status !== 0) {
    const error = new Error(options.failure || `${command} failed.`);
    error.status = result.status;
    error.stderr = result.stderr || '';
    throw error;
  }
  return options.inherit ? '' : result.stdout.trim();
}

function git(args) {
  return run('git', ['-C', ROOT, ...args], { failure: 'Git preflight failed.' });
}

export function buildContainerCreateBody(inspect, image, revision, deploymentId) {
  const configKeys = [
    'Hostname', 'Domainname', 'User', 'AttachStdin', 'AttachStdout', 'AttachStderr', 'ExposedPorts',
    'Tty', 'OpenStdin', 'StdinOnce', 'Env', 'Cmd', 'Healthcheck', 'ArgsEscaped', 'Volumes',
    'WorkingDir', 'Entrypoint', 'NetworkDisabled', 'MacAddress', 'OnBuild', 'StopSignal',
    'StopTimeout', 'Shell',
  ];
  const body = {};
  for (const key of configKeys) if (inspect.Config[key] !== undefined && inspect.Config[key] !== null) body[key] = inspect.Config[key];
  body.Image = image;
  body.Labels = { ...(inspect.Config.Labels || {}), 'org.opencontainers.image.revision': revision };
  if (deploymentId) body.Labels['app.llm-gateway.deployment-id'] = deploymentId;
  body.HostConfig = inspect.HostConfig;
  return body;
}

export function validateCloneableDockerConfiguration(inspect) {
  const unsupportedMount = (inspect.Mounts || []).find(mount => mount.Type !== 'bind');
  if (unsupportedMount) throw new Error('Existing container has a non-bind mount that cannot be cloned safely.');
  if (inspect.HostConfig?.AutoRemove) throw new Error('Existing container uses automatic removal and cannot be retained for rollback.');

  const networks = Object.entries(inspect.NetworkSettings?.Networks || {});
  const mode = inspect.HostConfig?.NetworkMode;
  if (['host', 'none'].includes(mode)) {
    if (networks.length !== 0) throw new Error('Existing host/none network shape is inconsistent.');
    return true;
  }
  if (networks.length !== 1) throw new Error('Existing container must have exactly one cloneable network attachment.');
  const [networkName, endpoint] = networks[0];
  const expectedName = mode === 'default' ? 'bridge' : mode;
  if (networkName !== expectedName) throw new Error('Existing primary network does not match HostConfig.NetworkMode.');
  if (endpoint.Aliases || endpoint.Links || endpoint.DriverOpts || endpoint.IPAMConfig) {
    throw new Error('Existing network aliases, links, driver options, or static IPAM cannot be cloned safely.');
  }
  return true;
}

function validateLoopbackDockerTarget(inspect, { container, hostPort }, label) {
  if (!/^[0-9a-f]{64}$/.test(inspect.Id || '')) throw new Error(`${label} container ID is invalid.`);
  if (inspect.Name !== `/${container}`) throw new Error(`${label} container identity does not match the approved target.`);
  if (inspect.HostConfig?.PublishAllPorts) throw new Error(`${label} must not publish all exposed ports.`);
  const exposedPorts = inspect.Config?.ExposedPorts || {};
  if (Object.keys(exposedPorts).length !== 1 || !Object.hasOwn(exposedPorts, '8080/tcp')) {
    throw new Error(`${label} must expose only the gateway HTTP port.`);
  }
  const portBindings = inspect.HostConfig?.PortBindings || {};
  if (Object.keys(portBindings).length !== 1 || !Array.isArray(portBindings['8080/tcp']) || portBindings['8080/tcp'].length !== 1) {
    throw new Error(`${label} must publish only the gateway HTTP port.`);
  }
  const binding = portBindings['8080/tcp'][0];
  if (binding.HostIp !== '127.0.0.1' || binding.HostPort !== hostPort) {
    throw new Error(`${label} must bind gateway HTTP to 127.0.0.1:${hostPort}.`);
  }
  const publishedPorts = inspect.NetworkSettings?.Ports || {};
  if (Object.keys(publishedPorts).length !== 1 || !Array.isArray(publishedPorts['8080/tcp']) || publishedPorts['8080/tcp'].length !== 1) {
    throw new Error(`${label} actual published ports do not match the approved target.`);
  }
  const published = publishedPorts['8080/tcp'][0];
  if (published.HostIp !== '127.0.0.1' || published.HostPort !== hostPort) {
    throw new Error(`${label} actual gateway port is not published on 127.0.0.1:${hostPort}.`);
  }
  return true;
}

export function validateMacStagingTarget(inspect, target) {
  if (target.kind !== 'docker' || target.container !== 'llm-gateway-staging'
    || target.baseUrl !== 'http://127.0.0.1:8882' || target.hostPort !== '8882') {
    throw new Error('mac-staging target definition is not the approved loopback Docker target.');
  }
  return validateLoopbackDockerTarget(inspect, target, 'mac-staging');
}

function validateMacTemplateTarget(inspect, target) {
  if (target.templateContainer !== 'llm-gateway' || target.templateBaseUrl !== 'http://127.0.0.1:8880'
    || target.templateHostPort !== '8880') throw new Error('Mac staging template definition is invalid.');
  return validateLoopbackDockerTarget(inspect, {
    container: target.templateContainer,
    hostPort: target.templateHostPort,
  }, 'Mac staging template');
}

function validateTemplateMountFiles(template) {
  const mounts = template.Mounts || [];
  if (mounts.length !== Object.keys(TEMPLATE_MOUNT_FILES).length) {
    throw new Error('Mac staging template mount set is incomplete or unexpected.');
  }
  for (const mount of mounts) {
    if (mount.Type !== 'bind' || !TEMPLATE_MOUNT_FILES[mount.Destination]) {
      throw new Error('Mac staging template has an unapproved bind destination.');
    }
    const metadata = lstatSync(mount.Source);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1 || metadata.uid !== process.getuid()
      || (metadata.mode & 0o077) !== 0) throw new Error('Mac staging template bind source is not a private owned regular file.');
  }
  return true;
}

export function isolateStagingConfiguration({ admin, keys, config }) {
  if (!admin || typeof admin !== 'object' || typeof admin.jwtSecret !== 'string'
    || !keys || !Array.isArray(keys.keys) || !config || typeof config !== 'object') {
    throw new Error('Mac staging template configuration is invalid.');
  }
  return {
    admin: { ...structuredClone(admin), jwtSecret: randomBytes(32).toString('hex') },
    keys: {
      ...structuredClone(keys),
      keys: keys.keys.map(key => ({
        ...key, id: randomUUID(), key: `sk-staging-${randomBytes(24).toString('base64url')}`,
      })),
    },
    config: {
      ...structuredClone(config), allowLocalServiceStart: false, modelServiceControllerUrl: undefined,
    },
  };
}

export function materializeStagingMountFiles(template, stagingDirectory = STAGING_STATE_DIRECTORY) {
  validateTemplateMountFiles(template);
  const sourceByDestination = new Map(template.Mounts.map(mount => [mount.Destination, mount.Source]));
  const isolated = isolateStagingConfiguration({
    admin: JSON.parse(readFileSync(sourceByDestination.get('/app/config/admin.json'), 'utf8')),
    keys: JSON.parse(readFileSync(sourceByDestination.get('/app/config/keys.json'), 'utf8')),
    config: JSON.parse(readFileSync(sourceByDestination.get('/app/config/config.json'), 'utf8')),
  });
  delete isolated.config.modelServiceControllerUrl;

  const parent = lstatSync(path.dirname(stagingDirectory));
  if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== process.getuid()) {
    throw new Error('Staging state parent must be an owned directory, not a symbolic link.');
  }
  let created = false;
  try {
    mkdirSync(stagingDirectory, { mode: 0o700 });
    created = true;
    const directory = lstatSync(stagingDirectory);
    if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid()
      || (directory.mode & 0o077) !== 0) throw new Error('Staging state directory is not private and owned.');
    const values = new Map([
      ['/app/config/admin.json', isolated.admin],
      ['/app/config/keys.json', isolated.keys],
      ['/app/config/config.json', isolated.config],
    ]);
    for (const [destination, file] of Object.entries(STAGING_MOUNT_FILES)) {
      const output = path.join(stagingDirectory, file);
      writeFileSync(output, `${JSON.stringify(values.get(destination), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      const metadata = lstatSync(output);
      if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.uid !== process.getuid()
        || metadata.nlink !== 1 || (metadata.mode & 0o077) !== 0) {
        throw new Error('Staging state file is not a private owned regular file.');
      }
    }
  } catch (error) {
    if (created) rmSync(stagingDirectory, { recursive: true, force: true });
    throw error;
  }
  return stagingDirectory;
}

export function buildMacStagingSnapshot(template, target, stagingDirectory = STAGING_STATE_DIRECTORY) {
  const snapshot = structuredClone(template);
  snapshot.Name = `/${target.container}`;
  snapshot.HostConfig.PortBindings = { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: target.hostPort }] };
  snapshot.NetworkSettings.Ports = { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: target.hostPort }] };
  snapshot.Mounts = snapshot.Mounts.filter(mount => STAGING_MOUNT_FILES[mount.Destination]).map(mount => ({
    ...mount, Source: path.join(stagingDirectory, STAGING_MOUNT_FILES[mount.Destination]),
  }));
  snapshot.HostConfig.Binds = snapshot.Mounts.map(mount => (
    `${mount.Source}:${mount.Destination}:${mount.RW ? 'rw' : 'ro'}`
  ));
  return snapshot;
}

function validateStagingMountIsolation(snapshot) {
  const mounts = snapshot.Mounts || [];
  if (mounts.length !== Object.keys(STAGING_MOUNT_FILES).length) throw new Error('Staging mount set is incomplete.');
  for (const mount of mounts) {
    const file = STAGING_MOUNT_FILES[mount.Destination];
    if (!file || mount.Source !== path.join(STAGING_STATE_DIRECTORY, file)) {
      throw new Error('Staging container shares an unapproved or production-backed mount.');
    }
  }
  return true;
}

export function validateDockerEndpoint(endpoint) {
  if (!endpoint.startsWith('unix://') || endpoint.length <= 'unix://'.length) {
    throw new Error('Only a local Unix-socket Docker context is supported.');
  }
  return endpoint.slice('unix://'.length);
}

export function validateRollbackImageMetadata({
  previousRevision, containerImageId, imageRevision, imageId, requireMainAncestor, isMainAncestor,
}) {
  if (!FULL_SHA.test(previousRevision || '')) throw new Error('Existing staging revision is missing or invalid.');
  if (requireMainAncestor && !isMainAncestor(previousRevision)) {
    throw new Error('Existing staging revision is not on origin/main; restore main before another branch test.');
  }
  if (imageRevision !== previousRevision) throw new Error('Existing staging rollback image has the wrong revision label.');
  if (!containerImageId || imageId !== containerImageId) throw new Error('Existing staging rollback image identity does not match the running image.');
  return previousRevision;
}

export function sanitizedEvidence({
  environment, revision, sourceBaseline, sourcePolicy, rollbackRevision, rollbackImageId,
  rollbackContainer, outcome, checks = {}, rollback = 'not-needed',
}) {
  const evidence = {
    version: 1,
    environment,
    revision,
    outcome,
    rollback,
    checks: {
      health: Boolean(checks.health),
      ui: Boolean(checks.ui),
      unauthorizedModels: Boolean(checks.unauthorizedModels),
      configurationPreserved: Boolean(checks.configurationPreserved),
    },
  };
  if (sourcePolicy) evidence.sourcePolicy = sourcePolicy;
  if (sourceBaseline) evidence.sourceBaseline = sourceBaseline;
  if (rollbackRevision) evidence.rollbackRevision = rollbackRevision;
  if (rollbackImageId) evidence.rollbackImageId = rollbackImageId;
  if (rollbackContainer) evidence.rollbackContainer = rollbackContainer;
  return evidence;
}

export function validatePhoneReleaseMetadata(metadata, revision) {
  if (!metadata || metadata.git_revision !== revision) throw new Error('Phone artifact revision does not match --revision.');
  if (metadata.target !== 'existing phone Linux arm64 Node 24 runtime') {
    throw new Error('Phone artifact target metadata is missing or wrong.');
  }
  return true;
}

export async function runMacSwapTransaction(operations) {
  let mutationStarted = false;
  let candidateCreationStarted = false;
  const checkpoint = async () => operations.checkInterruption?.();
  const recover = async () => {
    try {
      if (mutationStarted) {
        try {
          await operations.removePrevious();
          if (candidateCreationStarted) await operations.removeCandidate();
          if (operations.restorePrevious === false) {
            await operations.verifyAbsent?.();
            mutationStarted = false;
            return 'removed-failed-bootstrap';
          }
          await operations.createPrevious();
          await operations.startPrevious();
          await operations.waitForPrevious();
          await operations.verifyPrevious();
          mutationStarted = false;
          return 'recreated-previous-container';
        } catch {
          return 'failed';
        }
      }
      return 'not-needed';
    } finally {
      await operations.endMutation?.();
    }
  };
  try {
    await operations.preparePrevious?.();
    await checkpoint();
    await operations.beginMutation?.();
    mutationStarted = true;
    await operations.stopPrevious();
    await checkpoint();
    await operations.removePrevious();
    await checkpoint();
    candidateCreationStarted = true;
    await operations.createCandidate();
    await checkpoint();
    await operations.startCandidate();
    await checkpoint();
    await operations.waitForCandidate();
    await checkpoint();
    await operations.verifyCandidate();
    await checkpoint();
    mutationStarted = false;
    await operations.endMutation?.();
    return 'not-needed';
  } catch (error) {
    error.rollback = await recover();
    throw error;
  }
}

export function validateStagingBranchAncestry({ revision, sourceBaseline, originMainRevision, isAncestor }) {
  if (!FULL_SHA.test(originMainRevision || '')) throw new Error('Fetched origin/main revision is invalid.');
  if (!isAncestor(originMainRevision, sourceBaseline)) {
    throw new Error('Source baseline is not a descendant of current origin/main.');
  }
  if (!isAncestor(sourceBaseline, revision)) {
    throw new Error('Branch-test revision does not contain the source baseline.');
  }
  if (isAncestor(revision, originMainRevision)) {
    throw new Error('Branch-test revision is already on origin/main; use the normal deployment route.');
  }
  return true;
}

function isGitAncestor(ancestor, descendant) {
  const result = spawnSync('git', ['-C', ROOT, 'merge-base', '--is-ancestor', ancestor, descendant], {
    env: buildNestedGitEnvironment(process.env),
    stdio: 'ignore',
  });
  return !result.error && result.status === 0;
}

export function validateExistingCandidateImage({ stagingBranchTest, revision }, existingRevision) {
  if (stagingBranchTest) {
    throw new Error('Branch-test candidate image tag already exists; refusing prebuilt-image substitution.');
  }
  if (existingRevision !== revision) throw new Error('Existing immutable image tag has a different revision.');
  return true;
}

function assertRevision(options) {
  if (git(['rev-parse', `${options.revision}^{commit}`]) !== options.revision) {
    throw new Error('Revision does not resolve to the requested commit.');
  }
  if (!options.stagingBranchTest) {
    run('git', ['-C', ROOT, 'merge-base', '--is-ancestor', options.revision, 'origin/main'], {
      failure: 'Revision is not an ancestor of origin/main.',
    });
    return;
  }
  if (git(['rev-parse', `${options.sourceBaseline}^{commit}`]) !== options.sourceBaseline) {
    throw new Error('Source baseline does not resolve to the requested commit.');
  }
  run('git', ['-C', ROOT, 'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], {
    failure: 'Branch-test deployment requires a fresh origin/main fetch.',
  });
  options.originMainRevision = git(['rev-parse', 'origin/main']);
  if (!FULL_SHA.test(options.originMainRevision)) throw new Error('Fetched origin/main revision is invalid.');
  validateStagingBranchAncestry({
    revision: options.revision,
    sourceBaseline: options.sourceBaseline,
    originMainRevision: options.originMainRevision,
    isAncestor: isGitAncestor,
  });
}

function assertExactCleanCheckout(revision) {
  if (git(['rev-parse', 'HEAD']) !== revision) throw new Error('--build requires HEAD to equal --revision.');
  if (git(['status', '--porcelain']) !== '') throw new Error('--build requires a clean checkout.');
  const expected = git(['ls-tree', 'HEAD', 'Vendor/semantic-prompt-contract']).split(/\s+/)[2];
  const actual = git(['-C', 'Vendor/semantic-prompt-contract', 'rev-parse', 'HEAD']);
  if (!expected || expected !== actual) throw new Error('Pinned semantic-contract submodule is not at the recorded gitlink.');
}

function httpStatus(url) {
  return run('curl', ['--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}', '--max-time', '10', url], {
    failure: 'Endpoint check failed.',
  });
}

function endpointChecks(baseUrl) {
  return {
    health: httpStatus(`${baseUrl}/health`) === '200',
    ui: httpStatus(`${baseUrl}/ui`) === '200',
    unauthorizedModels: httpStatus(`${baseUrl}/v1/models`) === '401',
  };
}

function dockerInspect(container) {
  return JSON.parse(run('docker', ['inspect', container], { failure: 'Docker container inspection failed.' }))[0];
}

function dockerImageProvenance(image) {
  const output = run('docker', [
    'image', 'inspect', '--format', '{{.Id}}|{{index .Config.Labels "org.opencontainers.image.revision"}}', image,
  ], {
    failure: 'Docker image inspection failed.',
  });
  const separator = output.indexOf('|');
  if (separator <= 0) throw new Error('Candidate image provenance is invalid.');
  return { imageId: output.slice(0, separator), revision: output.slice(separator + 1) };
}

function findDockerImageProvenance(image) {
  try {
    return dockerImageProvenance(image);
  } catch (error) {
    if (/No such image:/i.test(error.stderr || '')) return undefined;
    throw error;
  }
}

function extractGitArchive(repository, revision, destination) {
  const archive = spawnSync('git', ['-C', repository, 'archive', '--format=tar', revision], {
    encoding: null,
    env: buildNestedGitEnvironment(process.env),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (archive.error || archive.status !== 0) throw new Error('Git archive creation failed.');
  const extracted = spawnSync('tar', ['-xf', '-', '-C', destination], {
    input: archive.stdout,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (extracted.error || extracted.status !== 0) throw new Error('Git archive extraction failed.');
}

export function createDockerBuildContext(revision) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'llm-gateway-build-context-'));
  try {
    extractGitArchive(ROOT, revision, directory);
    const submoduleRevision = git(['ls-tree', revision, 'Vendor/semantic-prompt-contract']).split(/\s+/)[2];
    if (!FULL_SHA.test(submoduleRevision || '')) throw new Error('Pinned semantic-contract gitlink is invalid.');
    const submoduleDestination = path.join(directory, 'Vendor/semantic-prompt-contract');
    mkdirSync(submoduleDestination, { recursive: true });
    extractGitArchive(path.join(ROOT, 'Vendor/semantic-prompt-contract'), submoduleRevision, submoduleDestination);
    return { directory, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function pinLocalDockerDaemon() {
  const endpoint = run('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], {
    failure: 'Docker context inspection failed.',
  });
  const socketPath = validateDockerEndpoint(endpoint);
  pinnedDockerHost = endpoint;
  return socketPath;
}

function validateRollbackImage(snapshot, requireMainAncestor) {
  const previousRevision = snapshot.Config?.Labels?.['org.opencontainers.image.revision'];
  const provenance = findDockerImageProvenance(snapshot.Image);
  if (!provenance) throw new Error('Existing staging rollback image is missing.');
  validateRollbackImageMetadata({
    previousRevision,
    containerImageId: snapshot.Image,
    imageRevision: provenance.revision,
    imageId: provenance.imageId,
    requireMainAncestor,
    isMainAncestor: revision => isGitAncestor(revision, 'origin/main'),
  });
  return { revision: previousRevision, imageId: provenance.imageId };
}

export function compareMounts(before, after) {
  const normalize = value => (value.Mounts || []).map(mount => `${mount.Type}\0${mount.Source}\0${mount.Destination}\0${mount.RW}`).sort();
  return JSON.stringify(normalize(before)) === JSON.stringify(normalize(after));
}

function assertBootstrapPortAvailable(target) {
  const dockerUsers = run('docker', ['ps', '--all', '--quiet', '--filter', `publish=${target.hostPort}`], {
    failure: 'Docker staging-port preflight failed.',
  });
  if (dockerUsers) throw new Error(`Mac staging loopback port ${target.hostPort} is already published by another container.`);
  const listener = spawnSync('/usr/sbin/lsof', [
    '-nP', `-iTCP@127.0.0.1:${target.hostPort}`, '-sTCP:LISTEN', '-t',
  ], { cwd: ROOT, stdio: 'ignore' });
  if (listener.error || ![0, 1].includes(listener.status)) throw new Error('Mac staging listener preflight failed.');
  if (listener.status === 0) throw new Error(`Mac staging loopback port ${target.hostPort} already has a listener.`);
}

function inspectMacDeploymentSource(target, { materialize = false } = {}) {
  const existing = findDockerContainerIdentity(target.container);
  if (existing) {
    const snapshot = dockerInspect(existing.id);
    validateMacStagingTarget(snapshot, target);
    validateStagingMountIsolation(snapshot);
    return { snapshot, bootstrap: false, checksBaseUrl: target.baseUrl };
  }
  const template = dockerInspect(target.templateContainer);
  validateMacTemplateTarget(template, target);
  validateTemplateMountFiles(template);
  assertBootstrapPortAvailable(target);
  if (materialize) materializeStagingMountFiles(template);
  return {
    snapshot: buildMacStagingSnapshot(template, target),
    templateSnapshot: template,
    templateId: template.Id,
    bootstrap: true,
    checksBaseUrl: target.templateBaseUrl,
  };
}

function dockerSocket() {
  if (!pinnedDockerHost) throw new Error('Docker daemon was not pinned before use.');
  return validateDockerEndpoint(pinnedDockerHost);
}

function dockerApi(socketPath, method, requestPath, body, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline;
    const succeed = value => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        resolve(value);
      }
    };
    const fail = error => {
      if (!settled) {
        settled = true;
        clearTimeout(deadline);
        reject(error);
      }
    };
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const request = http.request({
      socketPath,
      method,
      path: requestPath,
      signal,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        if (response.statusCode < 200 || response.statusCode >= 300) fail(new Error(`Docker API request failed with status ${response.statusCode}.`));
        else succeed(Buffer.concat(chunks).toString('utf8'));
      });
      response.on('aborted', () => fail(new Error('Docker API response was aborted.')));
      response.on('error', () => fail(new Error('Docker API response failed.')));
    });
    deadline = setTimeout(() => request.destroy(new Error('Docker API request deadline exceeded.')), 30000);
    request.on('error', () => fail(new Error('Docker API request failed.')));
    if (payload) request.write(payload);
    request.end();
  });
}

async function createContainerFromSnapshot(snapshot, image, revision, name, deploymentId, signal) {
  const socket = dockerSocket();
  const version = JSON.parse(await dockerApi(socket, 'GET', '/version', undefined, signal));
  if (!/^\d+\.\d+$/.test(version.ApiVersion || '')) throw new Error('Docker API version is invalid.');
  const body = buildContainerCreateBody(snapshot, image, revision, deploymentId);
  const response = JSON.parse(await dockerApi(
    socket, 'POST', `/v${version.ApiVersion}/containers/create?name=${encodeURIComponent(name)}`, body, signal,
  ));
  return response.Id;
}

function dockerContainerIdentity(container) {
  const output = run('docker', ['inspect', '--format', '{{.Id}}|{{.Name}}|{{.State.Running}}', container], {
    failure: 'Docker container identity inspection failed.',
  });
  const [id, name, running] = output.split('|');
  if (!/^[0-9a-f]{64}$/.test(id || '') || !name?.startsWith('/') || !['true', 'false'].includes(running)) {
    throw new Error('Docker container identity is invalid.');
  }
  return { id, name: name.slice(1), running: running === 'true' };
}

function findDockerContainerIdentity(container) {
  try {
    return dockerContainerIdentity(container);
  } catch (error) {
    if (/No such (object|container):/i.test(error.stderr || '')) return undefined;
    throw error;
  }
}

function ensureContainerRunning(containerId) {
  let identity = findDockerContainerIdentity(containerId);
  if (!identity) throw new Error('Recreated rollback container is missing.');
  if (identity.id !== containerId) throw new Error('Docker container identity changed.');
  if (!identity.running) {
    try {
      run('docker', ['start', containerId], { failure: 'Rollback start failed.' });
    } catch (error) {
      identity = findDockerContainerIdentity(containerId);
      if (!identity?.running) throw error;
    }
  }
}

async function removeContainerByIdEventually(containerId, failure) {
  for (;;) {
    if (!findDockerContainerIdentity(containerId)) return;
    try {
      run('docker', ['rm', '--force', containerId], { failure });
    } catch {
      // A lost acknowledgement may still complete in Docker. Re-inspect and retry the immutable ID.
    }
    if (!findDockerContainerIdentity(containerId)) return;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

function findDeploymentContainer(deploymentId) {
  const output = run('docker', [
    'ps', '--all', '--quiet', '--filter', `label=app.llm-gateway.deployment-id=${deploymentId}`,
  ], { failure: 'Candidate container lookup failed.' });
  const identifiers = output.split('\n').filter(Boolean);
  if (identifiers.length > 1) throw new Error('Multiple candidate containers matched the deployment identity.');
  if (identifiers.length === 0) return undefined;
  return findDockerContainerIdentity(identifiers[0])?.id;
}

export function installInterruptionHandlers(target, handler) {
  target.on('SIGINT', handler);
  target.on('SIGTERM', handler);
  return () => {
    target.removeListener('SIGINT', handler);
    target.removeListener('SIGTERM', handler);
  };
}

export function classifyDeploymentOwnership(labels, candidateDeploymentId, rollbackDeploymentId) {
  const deploymentId = labels?.['app.llm-gateway.deployment-id'];
  if (deploymentId === candidateDeploymentId) return 'candidate';
  if (deploymentId === rollbackDeploymentId) return 'rollback';
  return 'unrelated';
}

function acquireLocalLock(environment) {
  const directory = path.join(os.tmpdir(), `llm-gateway-deploy-${environment}.lock`);
  try {
    run('mkdir', [directory], { failure: `Deployment lock is already held for ${environment}.` });
    writeFileSync(path.join(directory, 'pid'), `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    throw error;
  }
  return () => rmSync(directory, { recursive: true, force: true });
}

async function waitForDockerHealth(container, checkInterruption = async () => {}) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    await checkInterruption();
    const state = run('docker', ['inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', container]);
    if (state === 'healthy' || state === 'running') return;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error('Candidate container did not become healthy.');
}

async function applyMac(options, target) {
  pinLocalDockerDaemon();
  const releaseLock = acquireLocalLock(options.environment);
  let lockReleased = false;
  let snapshot;
  let bootstrap = false;
  let templateId;
  let templateSnapshot;
  let stagingStateCreated = false;
  let deploymentSucceeded = false;
  let candidateId;
  let preserveStagingState = false;
  const deploymentId = randomUUID();
  const rollbackDeploymentId = randomUUID();
  let restoredPreviousId;
  const dockerAbortController = new AbortController();
  let interruptionRequested = false;
  const releaseOnce = () => {
    if (!lockReleased) {
      releaseLock();
      lockReleased = true;
    }
  };
  const interrupted = () => {
    interruptionRequested = true;
    dockerAbortController.abort();
  };
  const checkInterruption = async () => {
    await new Promise(resolve => setImmediate(resolve));
    if (interruptionRequested) {
      const error = new Error('Deployment interrupted.');
      error.interrupted = true;
      throw error;
    }
  };
  const removeInterruptionHandlers = installInterruptionHandlers(process, interrupted);
  try {
    const source = inspectMacDeploymentSource(target, { materialize: true });
    snapshot = source.snapshot;
    bootstrap = source.bootstrap;
    templateId = source.templateId;
    templateSnapshot = source.templateSnapshot;
    stagingStateCreated = bootstrap;
    validateCloneableDockerConfiguration(snapshot);
    if (snapshot.State?.Running !== true) throw new Error('Existing staging source container is not running.');
    const existingChecks = endpointChecks(source.checksBaseUrl);
    if (!existingChecks.health || !existingChecks.ui || !existingChecks.unauthorizedModels) {
      throw new Error('Existing container endpoint preflight failed.');
    }
    const rollbackImage = validateRollbackImage(snapshot, options.stagingBranchTest);
    const previousRevision = rollbackImage.revision;
    const image = options.image || `${target.imageRepository}:git-${options.revision}`;
    let candidateImage;
    if (options.build) {
      assertExactCleanCheckout(options.revision);
      const existing = findDockerImageProvenance(image);
      if (existing) {
        validateExistingCandidateImage(options, existing.revision);
        candidateImage = existing;
      } else {
        const buildContext = createDockerBuildContext(options.revision);
        const iidFile = path.join(os.tmpdir(), `llm-gateway-build-${process.pid}-${Date.now()}.iid`);
        try {
          run('docker', [
            'build', '--iidfile', iidFile, '--build-arg', `SOURCE_REVISION=${options.revision}`,
            '--tag', image, buildContext.directory,
          ], { inherit: true, failure: 'Docker image build failed.' });
          const builtImageId = readFileSync(iidFile, 'utf8').trim();
          if (!builtImageId.startsWith('sha256:')) throw new Error('Docker build did not return an immutable image ID.');
          candidateImage = dockerImageProvenance(builtImageId);
        } finally {
          rmSync(iidFile, { force: true });
          buildContext.cleanup();
        }
      }
    }
    candidateImage ||= findDockerImageProvenance(image);
    if (!candidateImage) throw new Error('Candidate image is missing.');
    if (candidateImage.revision !== options.revision) throw new Error('Candidate image revision label does not match --revision.');

    let checks;
    const locateCandidateId = () => {
      const byDeployment = findDeploymentContainer(deploymentId);
      if (byDeployment) return byDeployment;
      const byName = findDockerContainerIdentity(target.container);
      if (!byName) return undefined;
      const named = dockerInspect(byName.id);
      const ownership = classifyDeploymentOwnership(named.Config?.Labels, deploymentId, rollbackDeploymentId);
      if (ownership === 'rollback') return undefined;
      if (ownership !== 'candidate') {
        throw new Error('Staging container name is held by an unrelated container during candidate recovery.');
      }
      return byName.id;
    };
    const resolveCandidateId = () => {
      if (candidateId && findDockerContainerIdentity(candidateId)) return candidateId;
      return locateCandidateId();
    };
    const removeLocatedCandidate = async () => {
      const id = locateCandidateId();
      if (id) {
        await removeContainerByIdEventually(id, 'Failed candidate could not be removed.');
        if (bootstrap) preserveStagingState = false;
      } else if (bootstrap) {
        throw new Error('Candidate creation outcome is unresolved; staging state was retained for reconciliation.');
      }
      candidateId = undefined;
    };
    const locateRestoredPreviousId = () => {
      const byDeployment = findDeploymentContainer(rollbackDeploymentId);
      if (byDeployment) return byDeployment;
      const byName = findDockerContainerIdentity(target.container);
      if (!byName) return undefined;
      const named = dockerInspect(byName.id);
      if (named.Config?.Labels?.['app.llm-gateway.deployment-id'] !== rollbackDeploymentId) return undefined;
      return byName.id;
    };
    const createPrevious = async () => {
      for (;;) {
        restoredPreviousId = locateRestoredPreviousId();
        if (restoredPreviousId) return;
        await removeLocatedCandidate();
        try {
          restoredPreviousId = await createContainerFromSnapshot(
            snapshot, rollbackImage.imageId, previousRevision, target.container, rollbackDeploymentId,
          );
          return;
        } catch {
          restoredPreviousId = locateRestoredPreviousId();
          if (restoredPreviousId) return;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      }
    };
    const verifyRestored = () => {
      const id = restoredPreviousId || locateRestoredPreviousId();
      if (!id) throw new Error('Recreated rollback container is missing.');
      const identity = findDockerContainerIdentity(id);
      const restored = dockerInspect(id);
      if (!identity || identity.name !== target.container || !identity.running
        || restored.Image !== rollbackImage.imageId
        || restored.Config?.Labels?.['org.opencontainers.image.revision'] !== previousRevision) {
        throw new Error('Restored container identity check failed.');
      }
      const restoredChecks = endpointChecks(target.baseUrl);
      if (!restoredChecks.health || !restoredChecks.ui || !restoredChecks.unauthorizedModels) throw new Error('Restored endpoint checks failed.');
    };
    await checkInterruption();
    await runMacSwapTransaction({
      checkInterruption,
      beginMutation: () => { isolateChildSignals = true; },
      endMutation: () => { isolateChildSignals = false; },
      preparePrevious: () => {
        if (bootstrap && findDockerContainerIdentity(target.container)) {
          throw new Error('Staging container appeared after bootstrap preflight.');
        }
        const current = dockerInspect(bootstrap ? templateId : snapshot.Id);
        if (bootstrap) validateMacTemplateTarget(current, target);
        else validateMacStagingTarget(current, target);
        if (bootstrap) assertBootstrapPortAvailable(target);
        const expected = bootstrap ? templateSnapshot : snapshot;
        if (current.Image !== expected.Image || !compareMounts(expected, current)) {
          throw new Error('Validated staging container changed before the swap.');
        }
      },
      restorePrevious: !bootstrap,
      verifyAbsent: () => {
        if (findDockerContainerIdentity(target.container)) {
          throw new Error('Failed bootstrap left a staging container behind.');
        }
      },
      stopPrevious: () => {
        if (!bootstrap) run('docker', ['stop', '--time', '20', snapshot.Id], { failure: 'Existing container did not stop.' });
      },
      removePrevious: () => bootstrap
        ? undefined
        : removeContainerByIdEventually(snapshot.Id, 'Existing container could not be retired for replacement.'),
      createCandidate: async () => {
        if (bootstrap) preserveStagingState = true;
        candidateId = await createContainerFromSnapshot(
          snapshot, candidateImage.imageId, options.revision, target.container, deploymentId,
          dockerAbortController.signal,
        );
      },
      startCandidate: () => {
        const id = resolveCandidateId();
        if (!id) throw new Error('Candidate container could not be identified.');
        run('docker', ['start', id], { failure: 'Candidate container did not start.' });
      },
      waitForCandidate: () => {
        const id = resolveCandidateId();
        if (!id) throw new Error('Candidate container could not be identified.');
        return waitForDockerHealth(id, checkInterruption);
      },
      verifyCandidate: () => {
        checks = endpointChecks(target.baseUrl);
        const id = resolveCandidateId();
        if (!id) throw new Error('Candidate container could not be identified.');
        const candidate = dockerInspect(id);
        validateCloneableDockerConfiguration(candidate);
        validateMacStagingTarget(candidate, target);
        checks.configurationPreserved = compareMounts(snapshot, candidate);
        if (!Object.values(checks).every(Boolean)) throw new Error('Candidate checks failed.');
      },
      removeCandidate: removeLocatedCandidate,
      createPrevious,
      startPrevious: () => {
        const id = restoredPreviousId || locateRestoredPreviousId();
        if (!id) throw new Error('Recreated rollback container could not be identified.');
        ensureContainerRunning(id);
      },
      waitForPrevious: () => {
        const id = restoredPreviousId || locateRestoredPreviousId();
        if (!id) throw new Error('Recreated rollback container could not be identified.');
        return waitForDockerHealth(id);
      },
      verifyPrevious: verifyRestored,
    });
    deploymentSucceeded = true;
    console.log(JSON.stringify(sanitizedEvidence({
      environment: options.environment,
      revision: options.revision,
      sourceBaseline: options.sourceBaseline,
      sourcePolicy: options.stagingBranchTest ? 'staging-branch-test' : undefined,
      rollbackRevision: rollbackImage.revision,
      rollbackImageId: rollbackImage.imageId,
      outcome: 'deployed',
      checks,
    })));
  } catch (error) {
    if (interruptionRequested) error.interrupted = true;
    const rollback = error.rollback || 'not-needed';
    if (error.interrupted || rollback !== 'not-needed') console.error(JSON.stringify(sanitizedEvidence({
      environment: options.environment,
      revision: options.revision,
      sourceBaseline: options.sourceBaseline,
      sourcePolicy: options.stagingBranchTest ? 'staging-branch-test' : undefined,
      outcome: error.interrupted ? 'interrupted' : 'failed',
      rollback,
    })));
    throw error;
  } finally {
    try {
      if (stagingStateCreated && !deploymentSucceeded && !preserveStagingState
        && !findDockerContainerIdentity(target.container)) {
        rmSync(STAGING_STATE_DIRECTORY, { recursive: true, force: true });
      }
    } catch {
      console.error('Staging state cleanup was deferred for safe reconciliation.');
    } finally {
      isolateChildSignals = false;
      removeInterruptionHandlers();
      releaseOnce();
    }
  }
}

function validatePrivateFile(file, label) {
  const metadata = statSync(file);
  if (!metadata.isFile()) throw new Error(`${label} must be a regular file.`);
  if ((metadata.mode & 0o022) !== 0) throw new Error(`${label} must not be group/world writable.`);
}

function readPhoneArtifact(artifact, revision) {
  validatePrivateFile(artifact, 'Phone artifact');
  const entries = run('tar', ['-tzf', artifact], { failure: 'Phone artifact cannot be listed.' }).split('\n').filter(Boolean);
  if (entries.some(entry => entry.startsWith('/') || entry.split('/').includes('..'))) throw new Error('Phone artifact contains an unsafe path.');
  for (const required of ['app/RELEASE.json', 'app/package.json', 'app/dist/index.js']) {
    if (!entries.includes(required)) throw new Error(`Phone artifact is missing ${required}.`);
  }
  const metadata = JSON.parse(run('tar', ['-xOzf', artifact, 'app/RELEASE.json'], { failure: 'Phone release metadata cannot be read.' }));
  validatePhoneReleaseMetadata(metadata, revision);
  return createHash('sha256').update(readFileSync(artifact)).digest('hex');
}

function sshOptions(options, target) {
  return [
    '-i', options.sshIdentity,
    '-o', 'IdentitiesOnly=yes',
    '-o', 'BatchMode=yes',
    '-o', `UserKnownHostsFile=${options.knownHosts}`,
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `HostKeyAlias=${target.hostKeyAlias}`,
    '-o', 'ConnectTimeout=8',
  ];
}

function phoneReadOnlyPreflight(options, target) {
  validatePrivateFile(options.sshIdentity, 'SSH identity');
  validatePrivateFile(options.knownHosts, 'known_hosts');
  run('ssh', [...sshOptions(options, target), target.sshTarget,
    `/bin/sh -c 'test -r /opt/oneplus-llm/app/RELEASE.json && test -d /etc/oneplus-llm && rc-service ${target.service} status >/dev/null'`], {
    failure: 'Phone runtime preflight failed.',
  });
  const checks = endpointChecks(target.baseUrl);
  if (!checks.health || !checks.ui || !checks.unauthorizedModels) throw new Error('Existing phone endpoint preflight failed.');
  return checks;
}

function applyPhone(options, target) {
  const releaseLock = acquireLocalLock(options.environment);
  let ssh;
  let remoteDirectory;
  try {
    const digest = readPhoneArtifact(options.artifact, options.revision);
    phoneReadOnlyPreflight(options, target);
    remoteDirectory = `/home/server/.cache/llm-gateway-deploy/${options.revision}`;
    const remoteArtifact = `${remoteDirectory}/release.tar.gz`;
    const remoteInstaller = `${remoteDirectory}/install.sh`;
    ssh = sshOptions(options, target);
    run('ssh', [...ssh, target.sshTarget, `/bin/sh -c 'umask 077; mkdir -p ${remoteDirectory}'`], {
      failure: 'Phone staging directory could not be created.',
    });
    run('scp', [...ssh, options.artifact, `${target.sshTarget}:${remoteArtifact}`], { failure: 'Phone artifact upload failed.' });
    run('scp', [...ssh, path.join(ROOT, 'scripts/deploy/phone-install.sh'), `${target.sshTarget}:${remoteInstaller}`], {
      failure: 'Phone installer upload failed.',
    });
    const result = spawnSync('ssh', [
      '-tt', ...ssh, target.sshTarget,
      `sudo -k -- /bin/sh ${remoteInstaller} ${options.revision} ${digest} ${remoteArtifact} ${target.baseUrl}`,
    ], { cwd: ROOT, stdio: 'inherit' });
    if (result.error || result.status !== 0) throw new Error('Phone deployment failed; the remote installer attempted rollback.');
    console.log(JSON.stringify(sanitizedEvidence({
      environment: options.environment,
      revision: options.revision,
      outcome: 'deployed',
      checks: { health: true, ui: true, unauthorizedModels: true, configurationPreserved: true },
    })));
  } finally {
    if (ssh && remoteDirectory) {
      spawnSync('ssh', [...ssh, target.sshTarget, `/bin/sh -c 'rm -rf ${remoteDirectory}'`], { stdio: 'ignore' });
    }
    releaseLock();
  }
}

function plan(options, target) {
  if (target.kind === 'docker') {
    pinLocalDockerDaemon();
    const source = inspectMacDeploymentSource(target);
    const inspect = source.snapshot;
    validateCloneableDockerConfiguration(inspect);
    const rollbackImage = validateRollbackImage(inspect, options.stagingBranchTest);
    const checks = endpointChecks(source.checksBaseUrl);
    console.log(JSON.stringify({
      mode: 'plan',
      environment: options.environment,
      revision: options.revision,
      originMainRevision: options.originMainRevision,
      sourcePolicy: options.stagingBranchTest ? 'staging-branch-test' : 'origin-main',
      ...(options.sourceBaseline ? { sourceBaseline: options.sourceBaseline } : {}),
      targetKind: target.kind,
      bootstrap: source.bootstrap,
      currentRevision: rollbackImage.revision,
      rollbackImageId: rollbackImage.imageId,
      preservedMountCount: inspect.Mounts?.length || 0,
      cloneCompatibleNetworkCount: Object.keys(inspect.NetworkSettings?.Networks || {}).length,
      checks: { health: checks.health, ui: checks.ui, unauthorizedModels: checks.unauthorizedModels },
      applyConfirmation: deploymentConfirmation(options),
    }));
  } else {
    let checks = { health: false, ui: false, unauthorizedModels: false };
    if (options.sshIdentity && options.knownHosts) checks = phoneReadOnlyPreflight(options, target);
    if (options.artifact) readPhoneArtifact(options.artifact, options.revision);
    console.log(JSON.stringify({
      mode: 'plan',
      environment: options.environment,
      revision: options.revision,
      targetKind: target.kind,
      artifactValidated: Boolean(options.artifact),
      pinnedSshPreflight: Boolean(options.sshIdentity && options.knownHosts),
      checks,
      applyConfirmation: deploymentConfirmation(options),
    }));
  }
}

export async function main(argv = process.argv.slice(2)) {
  let options;
  try {
    options = parseArgs(argv);
    if (options.help) {
      console.log(usage());
      return 0;
    }
    assertRevision(options);
    if (options.stagingBranchTest) assertExactCleanCheckout(options.revision);
    const target = TARGETS[options.environment];
    if (!options.apply) plan(options, target);
    else if (target.kind === 'docker') await applyMac(options, target);
    else applyPhone(options, target);
    return 0;
  } catch (error) {
    console.error(`Deployment stopped safely: ${error.message}`);
    return error.interrupted ? 130 : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
