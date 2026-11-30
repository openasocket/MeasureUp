#!/usr/bin/env node
'use strict';

const { migrateCodexConfig } = require('./codex-config');
const { syncCursorHarness, mergeCursorHooksJson } = require('./cursor-sync');
const {
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
} = require('./antigravity-mode');
/**
 * MeasureUp (Delta Dana / Delta Dave) Cross-Platform Hermetic 8-Harness Installer & Updater
 *
 * Zero external dependencies (Node >=18 built-ins only; Windows, macOS, Linux).
 * Auto-discovers, syncs, and prunes superseded cache versions across all 8 Crew-compatible
 * AI coding harnesses without clobbering sibling Crew plugins:
 *   1. Claude Code         (~/.claude/plugins + known_marketplaces/installed_plugins/settings.json)
 *   2. OpenAI Codex        (~/.codex/plugins/cache/measureup/measureup/<ver> + config.toml)
 *   3. Grok CLI            (~/.grok/installed-plugins + registry.json + config.toml)
 *   4. Antigravity CLI     (~/.gemini/config/plugins/measureup)
 *   5. Gemini CLI          (~/.gemini/extensions/measureup)
 *   6. GitHub Copilot CLI  (copilot plugin marketplace add / update / install)
 *   7. Pi / Oh My Pi       (pi install / ~/.pi/agent/extensions)
 *   8. OpenCode / Kilo     (~/.config/opencode/plugins/measureup.mjs)
 *
 * Security Hardening (RT-GATE-10):
 *   - Strictly `shell: false` everywhere — zero shell string interpolation.
 *   - `scrubChildEnv` strips dangerous loader/git/shell env vars and sets `GIT_CONFIG_NOSYSTEM=1`.
 *   - `resolveCmdShim` + `buildSafeSpawnSpec` reject control chars, metacharacters, and trailing
 *     dots/spaces on `.cmd`/`.bat` shims, verify realpath containment, and fail closed.
 *   - `mergeGrokEnabledPluginsToml` enforces `^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$` and safely
 *     collapses single-line and multi-line `enabled = [...]` blocks while preserving sibling plugins.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { hasForbiddenDescriptorContent } = require('../hooks/ensemble');

const ROOT = path.resolve(__dirname, '..');
const PLUGIN_ID = 'measureup';
const REPO_SLUG = 'openasocket/MeasureUp';
const REPO_URL = 'https://github.com/openasocket/MeasureUp';
const REPO_GIT_URL = 'https://github.com/openasocket/MeasureUp.git';

const SYNC_ITEMS = [
  'AGENTS.md',
  'README.md',
  'SPEC.md',
  'CREW_PROTOCOL.md',
  'LICENSE',
  'crew-persona.json',
  'package.json',
  'plugin.json',
  'gemini-extension.json',
  '.claude-plugin',
  '.cursor-plugin',
  'rules',
  '.codex-plugin',
  '.crew',
  '.github',
  '.grok-plugin',
  '.opencode',
  'pi-extension',
  'agents',
  'skills',
  'hooks',
  'sparks',
  'assets',
  'favicon.ico',
];

const SAFE_PLUGIN_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PERSONA_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const MAX_DESCRIPTOR_BYTES = 32768;
const MAX_PRESENCE_LINE_BYTES = 4096;
const MAX_REGISTRY_BYTES = 1024 * 1024;
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const VALID_TOOLING_MODES = new Set(['auto', 'enabled', 'disabled']);
let atomicNonce = 0;
const SHELL_METACHAR_RE = /[&|;<>^%!`$\r\n\0"'()\t]/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const CMD_BATCH_EXT_RE = /\.(?:cmd|bat)[\s.]*$/i;
const SAFE_WIN_PATHEXT = new Set(['.exe', '.cmd', '.bat']);

const DANGEROUS_CHILD_ENV_VARS = [
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_PATH',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'ELECTRON_RUN_AS_NODE',
  'GIT_SSH_COMMAND',
  'GIT_SSH',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'BASH_ENV',
  'ENV',
  'ZDOTDIR',
  'CDPATH',
  'PROMPT_COMMAND',
];

function assertSafePluginId(value, context = 'pluginId') {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 64 ||
    !SAFE_PLUGIN_ID_RE.test(value)
  ) {
    throw new Error(
      `Invalid ${context}: must match ^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$ (1-64 chars), got ${JSON.stringify(String(value).slice(0, 64))}`
    );
  }
  return value;
}

function assertSafeVersion(value, fallback = '0.1.0') {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !SAFE_VERSION_RE.test(raw) || raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    return fallback;
  }
  return raw;
}

function readCurrentVersion(rootDir = ROOT) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    return assertSafeVersion(pkg && pkg.version, '0.1.0');
  } catch {
    return '0.1.0';
  }
}

function getHomeDir(env = process.env) {
  return (env && (env.HOME || env.USERPROFILE)) || os.homedir();
}

function resolveCrewConfigDir(env = process.env, homeOverride = null) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const raw = typeof effectiveEnv.CREW_CONFIG_DIR === 'string' ? effectiveEnv.CREW_CONFIG_DIR.trim() : '';
  if (raw) return path.resolve(raw);
  const home = homeOverride || getHomeDir(effectiveEnv);
  return path.join(home, '.config', 'crew');
}

function resolveMeasureUpConfigPath(env = process.env, homeOverride = null) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const xdg = typeof effectiveEnv.XDG_CONFIG_HOME === 'string' ? effectiveEnv.XDG_CONFIG_HOME.trim() : '';
  const base = xdg ? path.resolve(xdg) : path.join(homeOverride || getHomeDir(effectiveEnv), '.config');
  return path.join(base, PLUGIN_ID, 'config.json');
}

function normalizeToolingMode(raw, flagName = 'tooling mode') {
  if (raw === undefined || raw === null || raw === '') return 'auto';
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === 'on' || normalized === '1' || normalized === 'yes') {
    return 'enabled';
  }
  if (normalized === 'false' || normalized === 'off' || normalized === '0' || normalized === 'no') {
    return 'disabled';
  }
  if (!VALID_TOOLING_MODES.has(normalized)) {
    throw new Error(`Invalid ${flagName}: expected auto, enabled, or disabled`);
  }
  return normalized;
}

function sanitizePromptPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;
  return trimmed;
}

function readCrewRegistryTooling(env = process.env, homeOverride = null) {
  try {
    const regPath = path.join(resolveCrewConfigDir(env, homeOverride), 'registry.json');
    const st = fs.lstatSync(regPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_REGISTRY_BYTES) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const execModel = parsed && typeof parsed === 'object' ? parsed.executiveModel : null;
    if (!execModel || typeof execModel !== 'object') return {};
    const ti = execModel.toolingIntegration && typeof execModel.toolingIntegration === 'object'
      ? execModel.toolingIntegration
      : {};
    return {
      sloptimize: typeof ti.sloptimize === 'string' ? ti.sloptimize : undefined,
      graphNavigation: typeof ti.graphNavigation === 'string' ? ti.graphNavigation : undefined,
      sloptimizePromptPath: sanitizePromptPath(ti.sloptimizePromptPath || execModel.sloptimizePromptPath),
      graphNavigationPromptPath: sanitizePromptPath(
        ti.graphNavigationPromptPath || execModel.graphNavigationPromptPath
      ),
    };
  } catch {
    return {};
  }
}

function resolveToolingOptions(options = {}) {
  const env = options.env || process.env;
  const home = options.home || getHomeDir(env);
  const crewReg = readCrewRegistryTooling(env, home);
  const stDisabledEnv =
    env.ST_DISABLED === '1' || String(env.ST_DISABLED || '').trim().toLowerCase() === 'true';

  const rawSlop =
    options.sloptimizeMode !== undefined
      ? options.sloptimizeMode
      : env.CREW_SLOPTIMIZE_MODE !== undefined && String(env.CREW_SLOPTIMIZE_MODE).trim() !== ''
        ? env.CREW_SLOPTIMIZE_MODE
        : stDisabledEnv
          ? 'disabled'
          : crewReg.sloptimize !== undefined
            ? crewReg.sloptimize
            : 'auto';

  const rawGraph =
    options.graphNavigationMode !== undefined
      ? options.graphNavigationMode
      : env.CREW_GRAPH_NAVIGATION_MODE !== undefined && String(env.CREW_GRAPH_NAVIGATION_MODE).trim() !== ''
        ? env.CREW_GRAPH_NAVIGATION_MODE
        : crewReg.graphNavigation !== undefined
          ? crewReg.graphNavigation
          : 'auto';

  const sloptimize = normalizeToolingMode(rawSlop, '--sloptimize');
  const graphNavigation = normalizeToolingMode(rawGraph, '--graph-nav');

  const sloptimizePromptPath =
    sloptimize === 'disabled'
      ? null
      : sanitizePromptPath(options.sloptimizePromptPath) ||
        sanitizePromptPath(env.CREW_SLOPTIMIZE_PROMPT) ||
        sanitizePromptPath(crewReg.sloptimizePromptPath) ||
        null;

  const graphNavigationPromptPath =
    graphNavigation === 'disabled'
      ? null
      : sanitizePromptPath(options.graphNavigationPromptPath) ||
        sanitizePromptPath(env.CREW_GRAPH_NAVIGATION_PROMPT) ||
        sanitizePromptPath(crewReg.graphNavigationPromptPath) ||
        null;

  return {
    sloptimize,
    graphNavigation,
    sloptimizePromptPath,
    graphNavigationPromptPath,
  };
}

function persistToolingConfig(tooling, options = {}) {
  const env = options.env || process.env;
  const home = options.home || getHomeDir(env);
  const dryRun = Boolean(options.dryRun);
  const cfgPath = resolveMeasureUpConfigPath(env, home);

  if (dryRun) {
    return {
      persisted: false,
      dryRun: true,
      configPath: cfgPath,
      sloptimize: tooling.sloptimize,
      graphNavigation: tooling.graphNavigation,
      sloptimizePromptPath: tooling.sloptimizePromptPath,
      graphNavigationPromptPath: tooling.graphNavigationPromptPath,
      action: `would persist tooling policy (sloptimize=${tooling.sloptimize}, graphNavigation=${tooling.graphNavigation}) to ${cfgPath}`,
    };
  }

  assertNotSymlink(path.dirname(cfgPath), 'measureup config dir');
  assertNotSymlink(cfgPath, 'measureup config file');

  let existing = {};
  try {
    const st = fs.lstatSync(cfgPath);
    if (st.isFile() && st.size > 0 && st.size <= MAX_DESCRIPTOR_BYTES) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
      }
    }
  } catch {
    // Fresh standalone config
  }

  const nextCfg = {
    ...existing,
    tooling: {
      sloptimize: tooling.sloptimize,
      graphNavigation: tooling.graphNavigation,
      sloptimizePromptPath: tooling.sloptimizePromptPath,
      graphNavigationPromptPath: tooling.graphNavigationPromptPath,
      updatedAt: new Date().toISOString(),
    },
  };
  writeFileAtomic(cfgPath, JSON.stringify(nextCfg, null, 2) + '\n', 0o600);

  return {
    persisted: true,
    dryRun: false,
    configPath: cfgPath,
    sloptimize: tooling.sloptimize,
    graphNavigation: tooling.graphNavigation,
    sloptimizePromptPath: tooling.sloptimizePromptPath,
    graphNavigationPromptPath: tooling.graphNavigationPromptPath,
    action: `persisted tooling policy (sloptimize=${tooling.sloptimize}, graphNavigation=${tooling.graphNavigation}) -> ${cfgPath}`,
  };
}

function parseCliArgs(argv = []) {
  const opts = {
    help: false,
    dryRun: false,
    json: false,
    noPull: false,
    sloptimizeMode: undefined,
    graphNavigationMode: undefined,
    antigravityMode: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--no-pull') opts.noPull = true;
    else if (arg === '--sloptimize') opts.sloptimizeMode = 'enabled';
    else if (arg === '--no-sloptimize') opts.sloptimizeMode = 'disabled';
    else if (arg.startsWith('--sloptimize=')) {
      const rawVal = arg.slice('--sloptimize='.length);
      if (!rawVal.trim()) {
        throw new Error('Invalid --sloptimize: expected auto, enabled, or disabled');
      }
      opts.sloptimizeMode = normalizeToolingMode(rawVal, '--sloptimize');
    } else if (arg === '--graph-nav') opts.graphNavigationMode = 'enabled';
    else if (arg === '--no-graph-nav') opts.graphNavigationMode = 'disabled';
    else if (arg.startsWith('--graph-nav=')) {
      const rawVal = arg.slice('--graph-nav='.length);
      if (!rawVal.trim()) {
        throw new Error('Invalid --graph-nav: expected auto, enabled, or disabled');
      }
      opts.graphNavigationMode = normalizeToolingMode(rawVal, '--graph-nav');
    } else if (arg === '--antigravity-skills') opts.antigravityMode = 'skills';
    else if (arg === '--antigravity-agents') opts.antigravityMode = 'agents';
    else if (arg === '--antigravity-mode') {
      throw new Error('Invalid --antigravity-mode: expected skills or agents');
    } else if (arg.startsWith('--antigravity-mode=')) {
      const rawVal = arg.slice('--antigravity-mode='.length);
      opts.antigravityMode = normalizeAntigravityMode(rawVal, '--antigravity-mode', { requireValue: true });
    } else {
      throw new Error(`Unknown installer option: ${String(arg).slice(0, 80)}`);
    }
  }
  return opts;
}

function assertNotSymlink(targetPath, label = 'path') {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refused symlink ${label}: ${targetPath}`);
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
}

function writeFileAtomic(filePath, content, mode = 0o600) {
  assertNotSymlink(filePath, 'target file');
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}-${++atomicNonce}.tmp`;
  try {
    fs.writeFileSync(tmpFile, content, { encoding: 'utf8', mode, flag: 'wx' });
    fs.renameSync(tmpFile, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

function readAndValidatePersonaManifest(rootDir = ROOT) {
  const manifestPath = path.join(rootDir, 'crew-persona.json');
  let st;
  try {
    st = fs.lstatSync(manifestPath);
  } catch (err) {
    throw new Error(`Missing crew-persona.json at ${manifestPath}: ${err.message}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Invalid crew-persona.json: must be a regular non-symlink file (${manifestPath})`);
  }
  if (st.size === 0 || st.size > MAX_DESCRIPTOR_BYTES) {
    throw new Error(
      `Invalid crew-persona.json size (${st.size}B): must be 1..${MAX_DESCRIPTOR_BYTES} bytes`
    );
  }

  const rawText = fs.readFileSync(manifestPath, 'utf8');
  if (hasForbiddenDescriptorContent(rawText)) {
    throw new Error('Invalid crew-persona.json: forbidden secret, URL, or local path detected');
  }

  let manifest;
  try {
    manifest = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON in crew-persona.json: ${err.message}`);
  }

  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Invalid crew-persona.json: root must be a JSON object');
  }
  if (manifest.schemaVersion !== 1) {
    throw new Error(`Invalid crew-persona.json: schemaVersion must be 1, got ${manifest.schemaVersion}`);
  }
  if (typeof manifest.id !== 'string' || !PERSONA_ID_RE.test(manifest.id) || manifest.id !== PLUGIN_ID) {
    throw new Error(
      `Invalid crew-persona.json: id must match ^[a-z][a-z0-9-]{1,47}$ and equal "${PLUGIN_ID}"`
    );
  }
  if (typeof manifest.handle !== 'string' || !manifest.handle.trim()) {
    throw new Error('Invalid crew-persona.json: handle must be a non-empty string');
  }
  if (typeof manifest.version !== 'string' || !SAFE_VERSION_RE.test(manifest.version)) {
    throw new Error('Invalid crew-persona.json: version must be a safe semver string');
  }
  if (typeof manifest.kind !== 'string' || !manifest.kind.trim()) {
    throw new Error('Invalid crew-persona.json: kind must be a non-empty string');
  }
  if (typeof manifest.squad !== 'string' || !manifest.squad.trim()) {
    throw new Error('Invalid crew-persona.json: squad must be a non-empty string');
  }
  if (
    typeof manifest.pipelinePriority !== 'number' ||
    !Number.isInteger(manifest.pipelinePriority) ||
    manifest.pipelinePriority < 1
  ) {
    throw new Error('Invalid crew-persona.json: pipelinePriority must be a positive integer');
  }
  const expectedStore = `.${manifest.id}.json`;
  if (manifest.storeFile !== expectedStore) {
    throw new Error(
      `Invalid crew-persona.json: storeFile must equal "${expectedStore}", got ${JSON.stringify(manifest.storeFile)}`
    );
  }
  if (
    typeof manifest.wireEnvelope !== 'string' ||
    !manifest.wireEnvelope.startsWith('[') ||
    !manifest.wireEnvelope.endsWith(']')
  ) {
    throw new Error('Invalid crew-persona.json: wireEnvelope must be bracketed like "[MEASUREUP-SCORECARD]"');
  }
  if (
    !Array.isArray(manifest.alterEgos) ||
    manifest.alterEgos.length === 0 ||
    !manifest.alterEgos.every(
      (ae) =>
        ae &&
        typeof ae === 'object' &&
        typeof ae.id === 'string' &&
        ae.id.trim() &&
        typeof ae.name === 'string' &&
        ae.name.trim()
    )
  ) {
    throw new Error('Invalid crew-persona.json: alterEgos must be a non-empty array of {id, name}');
  }
  if (typeof manifest.themePosture !== 'string' || !manifest.themePosture.trim()) {
    throw new Error('Invalid crew-persona.json: themePosture must be a non-empty string');
  }
  if (
    !Array.isArray(manifest.gates) ||
    manifest.gates.length === 0 ||
    !manifest.gates.every((g) => typeof g === 'string' && g.trim())
  ) {
    throw new Error('Invalid crew-persona.json: gates must be a non-empty string array');
  }
  if (typeof manifest.pushbackDomain !== 'string' || !manifest.pushbackDomain.trim()) {
    throw new Error('Invalid crew-persona.json: pushbackDomain must be a non-empty string');
  }
  if (
    !Array.isArray(manifest.skills) ||
    manifest.skills.length === 0 ||
    !manifest.skills.every((s) => typeof s === 'string' && s.trim())
  ) {
    throw new Error('Invalid crew-persona.json: skills must be a non-empty string array');
  }
  if (manifest.memoryNamespace !== `memory/agents/${manifest.id}`) {
    throw new Error(`Invalid crew-persona.json: memoryNamespace must equal "memory/agents/${manifest.id}"`);
  }
  if (typeof manifest.enclaveAware !== 'boolean') {
    throw new Error('Invalid crew-persona.json: enclaveAware must be a boolean');
  }
  if (typeof manifest.installerScript !== 'string' || !manifest.installerScript.trim()) {
    throw new Error('Invalid crew-persona.json: installerScript must be a non-empty string');
  }

  return manifest;
}

/**
 * §4.5 Atomic Drop-In Presence Registration:
 *   - Reads & validates crew-persona.json.
 *   - Resolves CREW_CONFIG_DIR (env CREW_CONFIG_DIR || ~/.config/crew).
 *   - Unless dryRun, atomically writes (tmp + rename) ONLY measureup.json to
 *     $CREW_CONFIG_DIR/registry/personas/measureup.json and appends one <4096B LF-only
 *     JSONL presence event to $CREW_CONFIG_DIR/registry/presence.jsonl.
 *   - On dryRun, reports the target paths cleanly without creating or writing any files.
 */
function registerPersonaPresence(options = {}) {
  const rootDir = options.rootDir || ROOT;
  const env = options.env || process.env;
  const home = options.home || null;
  const dryRun = Boolean(options.dryRun);

  const manifest = readAndValidatePersonaManifest(rootDir);
  const crewConfigDir = resolveCrewConfigDir(env, home);
  const registryDir = path.join(crewConfigDir, 'registry');
  const personasDir = path.join(registryDir, 'personas');
  const descriptorPath = path.join(personasDir, `${manifest.id}.json`);
  const presencePath = path.join(registryDir, 'presence.jsonl');

  if (dryRun) {
    return {
      registered: false,
      dryRun: true,
      id: manifest.id,
      crewConfigDir,
      descriptorPath,
      presencePath,
      action: `would register ${descriptorPath} and append presence to ${presencePath}`,
    };
  }

  assertNotSymlink(crewConfigDir, 'crew config dir');
  assertNotSymlink(registryDir, 'registry dir');
  assertNotSymlink(personasDir, 'personas dir');
  assertNotSymlink(descriptorPath, 'persona descriptor');
  assertNotSymlink(presencePath, 'presence log');

  const serializedDescriptor = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(serializedDescriptor, 'utf8') > MAX_DESCRIPTOR_BYTES) {
    throw new Error(`Persona descriptor exceeds ${MAX_DESCRIPTOR_BYTES} bytes`);
  }
  writeFileAtomic(descriptorPath, serializedDescriptor, 0o600);

  const presenceEvent = {
    tsIso: new Date().toISOString(),
    event: 'installed',
    id: manifest.id,
    handle: manifest.handle,
    version: manifest.version,
    pipelinePriority: manifest.pipelinePriority,
    storeFile: manifest.storeFile,
  };
  const presenceLine = `${JSON.stringify(presenceEvent).replace(/[\r\n]+/g, ' ')}\n`;
  const presenceBytes = Buffer.byteLength(presenceLine, 'utf8');
  if (presenceBytes >= MAX_PRESENCE_LINE_BYTES || presenceLine.includes('\r')) {
    throw new Error(
      `Presence event (${presenceBytes}B) violates strict < ${MAX_PRESENCE_LINE_BYTES}B LF-only JSONL invariant`
    );
  }
  fs.mkdirSync(registryDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(presencePath, presenceLine, { encoding: 'utf8', mode: 0o600 });

  return {
    registered: true,
    dryRun: false,
    id: manifest.id,
    crewConfigDir,
    descriptorPath,
    presencePath,
    presenceEvent,
    action: `registered ${descriptorPath} and appended presence to ${presencePath}`,
  };
}

function scrubChildEnv(env = process.env) {
  const clean = { ...(env || {}) };
  for (const key of DANGEROUS_CHILD_ENV_VARS) {
    delete clean[key];
  }
  clean.GIT_CONFIG_NOSYSTEM = '1';
  return clean;
}

function hardenedGitArgs(subArgs) {
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return [
    '-c',
    `core.hooksPath=${nullDev}`,
    '-c',
    'core.symlinks=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'protocol.file.allow=never',
    '-c',
    'submodule.recurse=false',
    ...subArgs,
  ];
}

function containsShellMetacharacters(value) {
  return typeof value !== 'string' || SHELL_METACHAR_RE.test(value);
}

/**
 * Parses a verified npm `.cmd` shim (`"%dp0%\...\file.js"` or `"%~dp0\...\file.js"`)
 * into a direct `process.execPath` invocation after `fs.realpathSync` containment checks
 * inside the shim's base directory (`RT-GATE-10`). Fails closed (`null`) otherwise.
 */
function resolveCmdShim(cmdPath) {
  if (typeof cmdPath !== 'string' || !CMD_BATCH_EXT_RE.test(cmdPath)) {
    return null;
  }
  if (/[\s.]$/.test(cmdPath)) {
    return null;
  }
  try {
    const stat = fs.lstatSync(cmdPath);
    if (!stat.isFile() || stat.size > 16384) return null;

    const content = fs.readFileSync(cmdPath, 'utf8');
    const match = content.match(/"(?:%dp0%|%~dp0)[\\/]([^"\r\n]+\.(?:c?js|mjs))"/i);
    if (!match) return null;

    const relScript = match[1].replace(/\\/g, '/');
    if (relScript.startsWith('/') || relScript.includes('\0') || relScript.split('/').includes('..')) {
      return null;
    }

    const baseDir = fs.realpathSync(path.dirname(cmdPath));
    const candidate = path.resolve(baseDir, relScript);
    const resolvedScript = fs.realpathSync(candidate);

    const relCheck = path.relative(baseDir, resolvedScript);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return null;
    }
    if (!/\.(?:c?js|mjs)$/i.test(resolvedScript)) {
      return null;
    }
    if (!fs.statSync(resolvedScript).isFile()) {
      return null;
    }

    return {
      command: process.execPath,
      scriptPath: resolvedScript,
    };
  } catch {
    return null;
  }
}

/**
 * Builds a hermetic, shell-free (`shell: false` always) spawn spec (`RT-GATE-10`).
 * Rejects `\r`/`\n`/`\0` everywhere, rejects shell metacharacters and trailing dots/spaces
 * on `.cmd`/`.bat` shims, resolves verified npm `.cmd` shims to `process.execPath`, and fails
 * closed on unresolvable `.cmd`/`.bat` shims.
 */
function buildSafeSpawnSpec(binPath, args) {
  if (typeof binPath !== 'string' || !binPath || !Array.isArray(args)) {
    return { ok: false, error: 'invalid command arguments' };
  }
  if (CONTROL_CHAR_RE.test(binPath)) {
    return { ok: false, error: 'control characters rejected in executable path' };
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg)) {
      return { ok: false, error: 'control characters rejected in command argument' };
    }
  }

  if (CMD_BATCH_EXT_RE.test(binPath)) {
    if (/[\s.]$/.test(binPath)) {
      return { ok: false, error: 'trailing dot/space rejected on .cmd/.bat path (RT-GATE-10)' };
    }
    if (containsShellMetacharacters(binPath)) {
      return { ok: false, error: 'shell metacharacters rejected in .cmd/.bat path (RT-GATE-10)' };
    }
    for (const arg of args) {
      if (containsShellMetacharacters(arg)) {
        return { ok: false, error: 'shell metacharacters rejected in .cmd/.bat arguments (RT-GATE-10)' };
      }
    }
    const resolved = resolveCmdShim(binPath);
    if (!resolved) {
      return {
        ok: false,
        error: 'refused to execute unresolvable .cmd/.bat shim without verified Node entrypoint (RT-GATE-10)',
      };
    }
    return {
      ok: true,
      command: resolved.command,
      args: [resolved.scriptPath, ...args],
      shell: false,
      resolvedFromShim: true,
    };
  }

  return {
    ok: true,
    command: binPath,
    args: [...args],
    shell: false,
    resolvedFromShim: false,
  };
}

function findBinaryOnPath(binaryName, env = process.env) {
  if (!binaryName || typeof binaryName !== 'string') return null;
  const isWin = process.platform === 'win32';
  const home = getHomeDir(env);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = ((env && env.PATH) || '').split(pathSep).filter(Boolean);
  const extraDirs = isWin
    ? [
        path.join(home, '.grok', 'bin'),
        path.join(home, 'AppData', 'Roaming', 'npm'),
        path.join(home, 'AppData', 'Local', 'Programs'),
      ]
    : [
        path.join(home, '.grok', 'bin'),
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ];
  const searchDirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin
    ? env && env.PATHEXT
      ? env.PATHEXT.split(';')
          .map((e) => e.trim().toLowerCase())
          .filter((e) => SAFE_WIN_PATHEXT.has(e))
      : ['.exe', '.cmd', '.bat']
    : [''];

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function runCliSafe(binPath, args, env = process.env, timeoutMs = 25000, cwd = ROOT) {
  const spec = buildSafeSpawnSpec(binPath, args);
  if (!spec.ok) {
    return { ok: false, status: -1, stdout: '', stderr: spec.error };
  }
  const res = spawnSync(spec.command, spec.args, {
    cwd: cwd || ROOT,
    env: scrubChildEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: res.status === 0,
    status: res.status ?? -1,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
  };
}

function copyTreeFiltered(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const srcPath = path.join(srcDir, item);
    if (!fs.existsSync(srcPath)) continue;
    const destPath = path.join(destDir, item);
    fs.cpSync(srcPath, destPath, { recursive: true, force: true });
  }
}

function getLatestCommitSha(env = process.env, rootDir = ROOT) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin || !fs.existsSync(path.join(rootDir, '.git'))) return '';
  const res = runCliSafe(gitBin, hardenedGitArgs(['rev-parse', 'HEAD']), env, 5000, rootDir);
  return res.ok && /^[0-9a-fA-F]{7,64}$/.test(res.stdout) ? res.stdout.slice(0, 40) : '';
}

function maybePullLatest(env = process.env, rootDir = ROOT) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin || !fs.existsSync(path.join(rootDir, '.git'))) return { pulled: false, reason: 'no-git' };
  const st = runCliSafe(gitBin, hardenedGitArgs(['status', '--porcelain']), env, 4000, rootDir);
  if (!st.ok || st.stdout !== '') {
    return { pulled: false, reason: 'dirty-working-tree' };
  }
  const pull = runCliSafe(
    gitBin,
    hardenedGitArgs(['pull', '--ff-only', 'origin', 'main', '--tags']),
    env,
    15000,
    rootDir
  );
  return { pulled: pull.ok, reason: pull.ok ? 'pulled' : 'pull-skipped' };
}

// ---------------------------------------------------------------------------
// Strict Grok TOML Merger (Single-Line & Multi-Line `enabled = [...]`)
// ---------------------------------------------------------------------------

function stripTomlCommentOutsideQuotes(line) {
  let inQuote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && i + 1 < line.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) {
        inQuote = null;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function extractTomlStringElements(block) {
  const bracketStart = block.indexOf('[');
  const bracketEnd = block.lastIndexOf(']');
  if (bracketStart === -1 || bracketEnd <= bracketStart) return [];
  const inner = block.slice(bracketStart + 1, bracketEnd);
  const items = [];
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === '#') {
      while (i < inner.length && inner[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let val = '';
      let closed = false;
      while (i < inner.length) {
        const c = inner[i];
        if (quote === '"' && c === '\\' && i + 1 < inner.length) {
          val += '\\' + inner[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        val += c;
        i += 1;
      }
      if (closed) items.push(val);
    } else {
      i += 1;
    }
  }
  return items;
}

function countBracketDeltaOutsideQuotes(text) {
  let delta = 0;
  let inQuote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === inQuote) inQuote = null;
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '#') {
      break;
    } else if (ch === '[') {
      delta += 1;
    } else if (ch === ']') {
      delta -= 1;
    }
  }
  return delta;
}

function mergeGrokEnabledPluginsToml(tomlContent, pluginId = PLUGIN_ID) {
  const safePluginId = assertSafePluginId(pluginId, 'pluginId');
  const text = String(tomlContent || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  const hasRealPluginsHeader = lines.some(
    (line) => stripTomlCommentOutsideQuotes(line).trim() === '[plugins]'
  );
  if (!hasRealPluginsHeader) {
    const prefix = text.trimEnd();
    return (prefix ? `${prefix}\n\n` : '') + `[plugins]\nenabled = ["${safePluginId}"]\n`;
  }

  const collected = new Set();
  let scanInPlugins = false;
  let collectingBlock = false;
  let bracketDepth = 0;
  let blockBuf = '';

  for (const line of lines) {
    const code = stripTomlCommentOutsideQuotes(line);
    const trimmed = code.trim();
    if (!collectingBlock && /^\[.+\]$/.test(trimmed)) {
      scanInPlugins = trimmed === '[plugins]';
      continue;
    }
    if (scanInPlugins && !collectingBlock && /^enabled\s*=\s*\[/.test(trimmed)) {
      collectingBlock = true;
      blockBuf = code;
      bracketDepth = countBracketDeltaOutsideQuotes(code);
      if (bracketDepth <= 0) {
        for (const rawItem of extractTomlStringElements(blockBuf)) {
          const clean = rawItem.trim();
          if (clean && SAFE_PLUGIN_ID_RE.test(clean) && clean.length <= 64) {
            collected.add(clean);
          }
        }
        collectingBlock = false;
        blockBuf = '';
      }
      continue;
    }
    if (collectingBlock) {
      blockBuf += '\n' + code;
      bracketDepth += countBracketDeltaOutsideQuotes(code);
      if (bracketDepth <= 0) {
        for (const rawItem of extractTomlStringElements(blockBuf)) {
          const clean = rawItem.trim();
          if (clean && SAFE_PLUGIN_ID_RE.test(clean) && clean.length <= 64) {
            collected.add(clean);
          }
        }
        collectingBlock = false;
        blockBuf = '';
      }
    }
  }

  collected.add(safePluginId);
  const formattedArray = `enabled = [${[...collected].map((p) => `"${p}"`).join(', ')}]`;

  const out = [];
  let inPlugins = false;
  let insertedEnabledLine = false;
  let skippingBlock = false;
  let skipDepth = 0;

  for (const line of lines) {
    const code = stripTomlCommentOutsideQuotes(line);
    const trimmed = code.trim();
    if (skippingBlock) {
      skipDepth += countBracketDeltaOutsideQuotes(code);
      if (skipDepth <= 0) {
        skippingBlock = false;
      }
      continue;
    }
    if (/^\[.+\]$/.test(trimmed)) {
      if (inPlugins && !insertedEnabledLine) {
        out.push(formattedArray);
        insertedEnabledLine = true;
      }
      inPlugins = trimmed === '[plugins]';
      out.push(line);
      continue;
    }
    if (inPlugins && /^enabled\s*=\s*\[/.test(trimmed)) {
      if (!insertedEnabledLine) {
        out.push(formattedArray);
        insertedEnabledLine = true;
      }
      const depth = countBracketDeltaOutsideQuotes(code);
      if (depth > 0) {
        skippingBlock = true;
        skipDepth = depth;
      }
      continue;
    }
    out.push(line);
  }
  if (inPlugins && !insertedEnabledLine) {
    out.push(formattedArray);
  }
  return out.join('\n').trimEnd() + '\n';
}

// ---------------------------------------------------------------------------
// Superseded Cache-Version & Stale Duplicate Pruning (Claude, Codex, Grok)
// ---------------------------------------------------------------------------

/**
 * Prunes superseded `<old-version>` cache directories and stale duplicate plugin folders for
 * `measureup` without touching sibling Crew plugins:
 *   - Claude Code: `~/.claude/plugins/cache/measureup/measureup/<old-version>` (`entry !== version`)
 *   - OpenAI Codex: `~/.codex/plugins/cache/measureup/measureup/<old-version>` + stale `plugin-install-*`
 *   - Grok CLI: stale duplicate `~/.grok/installed-plugins/measureup-*` folders & obsolete `registry.json` keys
 *
 * Accepts either `(home, version, options)` or `({ home, env, version, dryRun, pluginId })`.
 */
function pruneSupersededCacheVersions(homeOrOptions, versionArg, extraOpts = {}) {
  let home;
  let env;
  let version;
  let dryRun;
  let pluginId;

  if (homeOrOptions && typeof homeOrOptions === 'object') {
    env = homeOrOptions.env || process.env;
    home = homeOrOptions.home || getHomeDir(env);
    version = assertSafeVersion(homeOrOptions.version || readCurrentVersion(), '0.1.0');
    dryRun = Boolean(homeOrOptions.dryRun);
    pluginId = assertSafePluginId(homeOrOptions.pluginId || PLUGIN_ID, 'pluginId');
  } else {
    env = (extraOpts && extraOpts.env) || process.env;
    home = homeOrOptions || getHomeDir(env);
    version = assertSafeVersion(versionArg || readCurrentVersion(), '0.1.0');
    dryRun = Boolean(extraOpts && extraOpts.dryRun);
    pluginId = assertSafePluginId((extraOpts && extraOpts.pluginId) || PLUGIN_ID, 'pluginId');
  }

  const summary = {
    version,
    pluginId,
    dryRun,
    claudePruned: [],
    codexPruned: [],
    grokPruned: [],
    grokRegistryKeysPruned: [],
  };

  // 1. Claude Code superseded cache versions
  const claudeRoot = (env && env.CLAUDE_CONFIG_DIR) || path.join(home, '.claude');
  const claudeCacheParent = path.join(claudeRoot, 'plugins', 'cache', pluginId, pluginId);
  const claudeCurrentDir = path.join(claudeCacheParent, version);
  if (fs.existsSync(claudeCacheParent) && fs.existsSync(claudeCurrentDir)) {
    try {
      for (const entry of fs.readdirSync(claudeCacheParent)) {
        if (entry === version) continue;
        const target = path.join(claudeCacheParent, entry);
        summary.claudePruned.push(target);
        if (!dryRun) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort pruning
    }
  }

  // 2. OpenAI Codex superseded cache versions + stale plugin-install-* temp dirs
  const codexRoot = (env && env.CODEX_HOME) || path.join(home, '.codex');
  const codexPersonaRoot = path.join(codexRoot, 'plugins', 'cache', pluginId);
  const codexCacheParent = path.join(codexPersonaRoot, pluginId);
  const codexCurrentDir = path.join(codexCacheParent, version);
  if (fs.existsSync(codexCacheParent) && fs.existsSync(codexCurrentDir)) {
    try {
      for (const entry of fs.readdirSync(codexCacheParent)) {
        if (entry === version) continue;
        const target = path.join(codexCacheParent, entry);
        summary.codexPruned.push(target);
        if (!dryRun) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort pruning
    }
  }
  if (fs.existsSync(codexPersonaRoot)) {
    try {
      for (const sibling of fs.readdirSync(codexPersonaRoot)) {
        if (!sibling.startsWith('plugin-install-')) continue;
        const target = path.join(codexPersonaRoot, sibling);
        summary.codexPruned.push(target);
        if (!dryRun) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort pruning
    }
  }

  // 3. Grok CLI stale duplicate `<pluginId>-*` directories & obsolete `registry.json` keys
  const grokRoot = path.join(home, '.grok');
  const grokInstalledDir = path.join(grokRoot, 'installed-plugins');
  if (fs.existsSync(grokInstalledDir)) {
    try {
      const matchingDirs = fs
        .readdirSync(grokInstalledDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && (d.name === `${pluginId}-local` || d.name.startsWith(`${pluginId}-`)))
        .map((d) => {
          const full = path.join(grokInstalledDir, d.name);
          let mtimeMs = 0;
          try {
            mtimeMs = fs.statSync(full).mtimeMs;
          } catch {
            mtimeMs = 0;
          }
          return { name: d.name, full, isLocalFallback: d.name === `${pluginId}-local`, mtimeMs };
        })
        .sort((a, b) => {
          if (a.isLocalFallback !== b.isLocalFallback) return a.isLocalFallback ? 1 : -1;
          if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
          return a.name.localeCompare(b.name);
        });

      const canonical = matchingDirs[0];
      const canonicalName = (canonical && canonical.name) || `${pluginId}-local`;

      for (const stale of matchingDirs.slice(1)) {
        summary.grokPruned.push(stale.full);
        if (!dryRun) {
          fs.rmSync(stale.full, { recursive: true, force: true });
        }
      }

      const regFile = path.join(grokInstalledDir, 'registry.json');
      if (fs.existsSync(regFile)) {
        const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
        if (reg && typeof reg === 'object' && reg.repos && typeof reg.repos === 'object') {
          let changed = false;
          for (const regKey of Object.keys(reg.repos)) {
            if (
              regKey !== canonicalName &&
              (regKey === `${pluginId}-local` || regKey.startsWith(`${pluginId}-`))
            ) {
              summary.grokRegistryKeysPruned.push(regKey);
              delete reg.repos[regKey];
              changed = true;
            }
          }
          if (changed && !dryRun) {
            fs.writeFileSync(regFile, JSON.stringify(reg, null, 2) + '\n', 'utf8');
          }
        }
      }
    } catch {
      // Best-effort pruning
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Per-Harness Sync Routines (8 Harnesses, Zero Sibling Clobbering)
// ---------------------------------------------------------------------------

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const claudeRoot = (opts.env && opts.env.CLAUDE_CONFIG_DIR) || path.join(home, '.claude');
  const pluginsRoot = path.join(claudeRoot, 'plugins');
  const hasDir = fs.existsSync(claudeRoot);
  if (!binPath && !hasDir) {
    return { harness: 'Claude Code', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'Claude Code',
      detected: true,
      binary: binPath || claudeRoot,
      action: `would sync v${version}, merge settings.json, and prune superseded cache versions`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', PLUGIN_ID], opts.env);
    const up = runCliSafe(binPath, ['plugin', 'update', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
    if (!up.ok) {
      runCliSafe(binPath, ['plugin', 'install', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
    }
    actions.push('CLI synced');
  }

  if (hasDir || fs.existsSync(pluginsRoot)) {
    fs.mkdirSync(pluginsRoot, { recursive: true });
    const nowIso = new Date().toISOString();
    const mpDir = path.join(pluginsRoot, 'marketplaces', PLUGIN_ID);
    copyTreeFiltered(ROOT, mpDir);

    const cacheParent = path.join(pluginsRoot, 'cache', PLUGIN_ID, PLUGIN_ID);
    const targetCacheDir = path.join(cacheParent, version);
    copyTreeFiltered(ROOT, targetCacheDir);

    const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
    try {
      const known = fs.existsSync(knownMpFile)
        ? JSON.parse(fs.readFileSync(knownMpFile, 'utf8'))
        : {};
      known[PLUGIN_ID] = {
        source: { source: 'github', repo: REPO_SLUG },
        installLocation: mpDir,
        lastUpdated: nowIso,
      };
      fs.writeFileSync(knownMpFile, JSON.stringify(known, null, 2) + '\n', 'utf8');
    } catch {
      // Preserve unreadable existing file
    }

    const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
    try {
      const data = fs.existsSync(installedFile)
        ? JSON.parse(fs.readFileSync(installedFile, 'utf8'))
        : { version: 2, plugins: {} };
      data.plugins = data.plugins || {};
      const key = `${PLUGIN_ID}@${PLUGIN_ID}`;
      const prev = Array.isArray(data.plugins[key]) && data.plugins[key][0];
      data.plugins[key] = [
        {
          scope: (prev && prev.scope) || 'user',
          installPath: targetCacheDir,
          version,
          installedAt: (prev && prev.installedAt) || nowIso,
          lastUpdated: nowIso,
          ...(commitSha ? { gitCommitSha: commitSha } : {}),
        },
      ];
      fs.writeFileSync(installedFile, JSON.stringify(data, null, 2) + '\n', 'utf8');
    } catch {
      // Preserve unreadable existing file
    }

    const settingsFile = path.join(claudeRoot, 'settings.json');
    try {
      const s = fs.existsSync(settingsFile)
        ? JSON.parse(fs.readFileSync(settingsFile, 'utf8'))
        : {};
      s.enabledPlugins = s.enabledPlugins || {};
      s.enabledPlugins[`${PLUGIN_ID}@${PLUGIN_ID}`] = true;
      s.extraKnownMarketplaces = s.extraKnownMarketplaces || {};
      s.extraKnownMarketplaces[PLUGIN_ID] = {
        source: { source: 'github', repo: REPO_SLUG },
      };
      fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2) + '\n', 'utf8');
    } catch {
      // Preserve unreadable existing file
    }

    const pruned = pruneSupersededCacheVersions(home, version, { env: opts.env, dryRun: false });
    actions.push(`cache synced -> v${version}`);
    if (pruned.claudePruned.length > 0) {
      actions.push(`pruned ${pruned.claudePruned.length} stale version(s)`);
    }
  }

  return {
    harness: 'Claude Code',
    detected: true,
    binary: binPath || claudeRoot,
    action: actions.join(' · ') || `updated to v${version}`,
  };
}

function syncCodex(binPath, home, version, opts) {
  migrateCodexConfig({ home, env: opts.env, binary: binPath, dryRun: opts.dryRun });
  const codexRoot = (opts.env && opts.env.CODEX_HOME) || path.join(home, '.codex');
  const hasDir = fs.existsSync(codexRoot);
  if (!binPath && !hasDir) {
    return { harness: 'OpenAI Codex', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'OpenAI Codex',
      detected: true,
      binary: binPath || codexRoot,
      action: `would sync v${version}, merge config.toml, and prune superseded cache/temp dirs`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'add', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
    actions.push('CLI synced');
  }

  if (hasDir || binPath) {
    const cacheParent = path.join(codexRoot, 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID);
    const targetCacheDir = path.join(cacheParent, version);
    copyTreeFiltered(ROOT, targetCacheDir);
    actions.push(`cache synced -> v${version}`);

    const configToml = path.join(codexRoot, 'config.toml');
    try {
      let toml = fs.existsSync(configToml) ? fs.readFileSync(configToml, 'utf8') : '';
      let changed = false;
      if (!toml.includes(`[marketplaces.${PLUGIN_ID}]`)) {
        toml =
          (toml.trimEnd() ? `${toml.trimEnd()}\n\n` : '') +
          `[marketplaces.${PLUGIN_ID}]\nsource_type = "git"\nsource = "${REPO_GIT_URL}"\n`;
        changed = true;
      }
      if (!toml.includes(`[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]`)) {
        toml =
          (toml.trimEnd() ? `${toml.trimEnd()}\n\n` : '') +
          `[plugins."${PLUGIN_ID}@${PLUGIN_ID}"]\nenabled = true\n`;
        changed = true;
      } else if (
        new RegExp(`(\\[plugins\\."${PLUGIN_ID}@${PLUGIN_ID}"\\]\\s*\\n\\s*enabled\\s*=\\s*)false`, 'i').test(
          toml
        )
      ) {
        toml = toml.replace(
          new RegExp(`(\\[plugins\\."${PLUGIN_ID}@${PLUGIN_ID}"\\]\\s*\\n\\s*enabled\\s*=\\s*)false`, 'gi'),
          '$1true'
        );
        changed = true;
      }
      if (changed) {
        fs.mkdirSync(codexRoot, { recursive: true });
        fs.writeFileSync(configToml, toml.trimEnd() + '\n', 'utf8');
        actions.push('merged config.toml');
      }
    } catch {
      // Best-effort TOML merge
    }

    const pruned = pruneSupersededCacheVersions(home, version, { env: opts.env, dryRun: false });
    if (pruned.codexPruned.length > 0) {
      actions.push(`pruned ${pruned.codexPruned.length} stale dir(s)`);
    }
  }

  return {
    harness: 'OpenAI Codex',
    detected: true,
    binary: binPath || codexRoot,
    action: actions.join(' · ') || `updated to v${version}`,
  };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = fs.existsSync(grokRoot);
  if (!binPath && !hasDir) {
    return { harness: 'Grok CLI', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'Grok CLI',
      detected: true,
      binary: binPath || grokRoot,
      action: `would sync v${version}, merge config.toml, and prune duplicate ${PLUGIN_ID}-* entries`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'install', REPO_SLUG, '--trust'], opts.env);
    actions.push('CLI synced');
  }

  const nowIso = new Date().toISOString();
  const installedDir = path.join(grokRoot, 'installed-plugins');
  fs.mkdirSync(installedDir, { recursive: true });

  const matchingDirs = fs
    .readdirSync(installedDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && (d.name === `${PLUGIN_ID}-local` || d.name.startsWith(`${PLUGIN_ID}-`)))
    .map((d) => {
      const full = path.join(installedDir, d.name);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(full).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { name: d.name, isLocalFallback: d.name === `${PLUGIN_ID}-local`, mtimeMs };
    })
    .sort((a, b) => {
      if (a.isLocalFallback !== b.isLocalFallback) return a.isLocalFallback ? 1 : -1;
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return a.name.localeCompare(b.name);
    });

  const targetFolder = (matchingDirs[0] && matchingDirs[0].name) || `${PLUGIN_ID}-local`;
  const targetPath = path.join(installedDir, targetFolder);
  copyTreeFiltered(ROOT, targetPath);

  const regFile = path.join(installedDir, 'registry.json');
  try {
    const reg = fs.existsSync(regFile)
      ? JSON.parse(fs.readFileSync(regFile, 'utf8'))
      : { version: 1, repos: {} };
    reg.repos = reg.repos || {};
    const existing = reg.repos[targetFolder];
    reg.repos[targetFolder] = {
      kind: {
        type: 'Git',
        url: REPO_URL,
        commit: commitSha || (existing && existing.kind && existing.kind.commit) || 'HEAD',
      },
      installed_at: (existing && existing.installed_at) || nowIso,
      updated_at: nowIso,
      path: targetPath,
      plugins: { [PLUGIN_ID]: {} },
    };
    fs.writeFileSync(regFile, JSON.stringify(reg, null, 2) + '\n', 'utf8');
  } catch {
    // Best-effort registry update
  }
  actions.push(`synced ${targetFolder} -> v${version}`);

  const pruned = pruneSupersededCacheVersions(home, version, { env: opts.env, dryRun: false });
  if (pruned.grokPruned.length > 0 || pruned.grokRegistryKeysPruned.length > 0) {
    actions.push(
      `pruned ${pruned.grokPruned.length} duplicate dir(s), ${pruned.grokRegistryKeysPruned.length} key(s)`
    );
  }

  const cfgFile = path.join(grokRoot, 'config.toml');
  try {
    const raw = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '';
    const normalized = mergeGrokEnabledPluginsToml(raw, PLUGIN_ID);
    if (normalized !== raw) {
      fs.writeFileSync(cfgFile, normalized, 'utf8');
      actions.push('merged config.toml');
    }
  } catch {
    // Best-effort TOML merge
  }

  return {
    harness: 'Grok CLI',
    detected: true,
    binary: binPath || grokRoot,
    action: actions.join(' · ') || `updated to v${version}`,
  };
}

function syncAntigravity(binPath, home, version, opts) {
  const agyPluginsRoot = path.join(home, '.gemini', 'config', 'plugins');
  const agyPluginDir = path.join(agyPluginsRoot, PLUGIN_ID);
  const antigravityMode = resolveAntigravityMode(opts, opts && opts.env);
  const hasDir = fs.existsSync(agyPluginsRoot);
  if (!binPath && !hasDir) {
    return { harness: 'Antigravity CLI', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'Antigravity CLI',
      detected: true,
      binary: binPath || agyPluginDir,
      antigravityMode,
      action: `would sync ~/.gemini/config/plugins/${PLUGIN_ID} -> v${version} (mode=${antigravityMode})`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'install', REPO_URL], opts.env);
    actions.push('CLI synced');
  }
  let syncedPluginDir = false;
  if (hasDir || fs.existsSync(agyPluginDir) || binPath) {
    copyTreeFiltered(ROOT, agyPluginDir);
    actions.push(`synced ~/.gemini/config/plugins/${PLUGIN_ID} -> v${version}`);
    syncedPluginDir = true;
  }
  if (syncedPluginDir || fs.existsSync(agyPluginDir)) {
    applyAntigravityPluginMode(agyPluginDir, antigravityMode);
    syncAntigravityGlobalRule(home, antigravityMode);
    actions.push(`mode=${antigravityMode}`);
  }
  return {
    harness: 'Antigravity CLI',
    detected: true,
    binary: binPath || agyPluginDir,
    antigravityMode,
    action: actions.join(' · '),
  };
}

function syncGeminiCli(binPath, home, version, opts) {
  const geminiExtRoot = path.join(home, '.gemini', 'extensions');
  const extDir = path.join(geminiExtRoot, PLUGIN_ID);
  const hasDir = fs.existsSync(geminiExtRoot);
  if (!binPath && !hasDir) {
    return { harness: 'Gemini CLI', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'Gemini CLI',
      detected: true,
      binary: binPath || extDir,
      action: `would sync ~/.gemini/extensions/${PLUGIN_ID} -> v${version}`,
    };
  }

  copyTreeFiltered(ROOT, extDir);
  return {
    harness: 'Gemini CLI',
    detected: true,
    binary: binPath || extDir,
    action: `synced ~/.gemini/extensions/${PLUGIN_ID} -> v${version}`,
  };
}

function syncCopilotCli(binPath, home, version, opts) {
  const copilotDir = path.join(home, '.copilot');
  const hasDir = fs.existsSync(copilotDir);
  if (!binPath && !hasDir) {
    return { harness: 'GitHub Copilot CLI', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'GitHub Copilot CLI',
      detected: true,
      binary: binPath || copilotDir,
      action: `would run copilot marketplace add/update/install -> v${version}`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', PLUGIN_ID], opts.env);
    const up = runCliSafe(binPath, ['plugin', 'update', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
    if (!up.ok) {
      runCliSafe(binPath, ['plugin', 'install', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
    }
    actions.push(`CLI updated -> v${version}`);
  } else if (hasDir) {
    copyTreeFiltered(ROOT, path.join(copilotDir, 'plugins', PLUGIN_ID));
    actions.push(`synced ~/.copilot/plugins/${PLUGIN_ID} -> v${version}`);
  }

  return {
    harness: 'GitHub Copilot CLI',
    detected: true,
    binary: binPath || copilotDir,
    action: actions.join(' · ') || `updated to v${version}`,
  };
}

function syncPi(bins, home, version, opts) {
  const piBin = bins.pi || bins.omp;
  const piExtDir = path.join(home, '.pi', 'agent', 'extensions');
  const ompExtDir = path.join(home, '.omp', 'agent', 'extensions');
  const hasDir = fs.existsSync(piExtDir) || fs.existsSync(ompExtDir);
  if (!piBin && !hasDir) {
    return { harness: 'Pi / Oh My Pi', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'Pi / Oh My Pi',
      detected: true,
      binary: piBin || (fs.existsSync(piExtDir) ? piExtDir : ompExtDir),
      action: `would sync pi-extension -> v${version}`,
    };
  }

  const actions = [];
  if (piBin) {
    runCliSafe(piBin, ['install', ROOT], opts.env);
    actions.push('pi install synced');
  }
  if (fs.existsSync(piExtDir)) {
    copyTreeFiltered(ROOT, path.join(piExtDir, PLUGIN_ID));
    actions.push(`synced ~/.pi/agent/extensions/${PLUGIN_ID} -> v${version}`);
  }
  if (fs.existsSync(ompExtDir)) {
    copyTreeFiltered(ROOT, path.join(ompExtDir, PLUGIN_ID));
    actions.push(`synced ~/.omp/agent/extensions/${PLUGIN_ID} -> v${version}`);
  }
  return {
    harness: 'Pi / Oh My Pi',
    detected: true,
    binary: piBin || piExtDir,
    action: actions.join(' · ') || `synced pi-extension -> v${version}`,
  };
}

function syncOpenCode(bins, home, version, opts) {
  const ocBin = bins.opencode || bins.kilo;
  const ocRoot = path.join(home, '.config', 'opencode');
  const ocPluginsDir = path.join(ocRoot, 'plugins');
  const hasDir = fs.existsSync(ocRoot);
  if (!ocBin && !hasDir) {
    return { harness: 'OpenCode / Kilo Code', detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      harness: 'OpenCode / Kilo Code',
      detected: true,
      binary: ocBin || ocPluginsDir,
      action: `would sync ~/.config/opencode/plugins/${PLUGIN_ID}.mjs -> v${version}`,
    };
  }

  const bundleDir = path.join(ocRoot, PLUGIN_ID);
  copyTreeFiltered(ROOT, bundleDir);
  fs.mkdirSync(ocPluginsDir, { recursive: true });
  const shim = [
    '// MeasureUp (Delta Dana / Delta Dave) OpenCode / Kilo Code plugin entrypoint.',
    `export * from '../${PLUGIN_ID}/.opencode/plugins/${PLUGIN_ID}.mjs';`,
    `export { default } from '../${PLUGIN_ID}/.opencode/plugins/${PLUGIN_ID}.mjs';`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(ocPluginsDir, `${PLUGIN_ID}.mjs`), shim, 'utf8');

  return {
    harness: 'OpenCode / Kilo Code',
    detected: true,
    binary: ocBin || ocPluginsDir,
    action: `synced ~/.config/opencode/plugins/${PLUGIN_ID}.mjs -> v${version}`,
  };
}

// ---------------------------------------------------------------------------
// Orchestrator & Report Formatter
// ---------------------------------------------------------------------------

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const noPull = options.noPull !== undefined ? Boolean(options.noPull) : dryRun;
  const home = options.home || getHomeDir(env);
  const toolingResolved = resolveToolingOptions({
    sloptimizeMode: options.sloptimizeMode,
    graphNavigationMode: options.graphNavigationMode,
    sloptimizePromptPath: options.sloptimizePromptPath,
    graphNavigationPromptPath: options.graphNavigationPromptPath,
    env,
    home,
  });
  const effectiveEnv =
    toolingResolved.sloptimize === 'disabled' ? { ...env, ST_DISABLED: '1' } : env;
  const antigravityMode = resolveAntigravityMode(options, effectiveEnv);

  if (!dryRun && !noPull && options.pull === true) {
    maybePullLatest(effectiveEnv, ROOT);
  }

  const version = readCurrentVersion(ROOT);
  const commitSha = getLatestCommitSha(effectiveEnv, ROOT);

  const bins = {
    claude: findBinaryOnPath('claude', effectiveEnv),
    codex: findBinaryOnPath('codex', effectiveEnv),
    copilot: findBinaryOnPath('copilot', effectiveEnv),
    grok: findBinaryOnPath('grok', effectiveEnv),
    agy: findBinaryOnPath('agy', effectiveEnv),
    gemini: findBinaryOnPath('gemini', effectiveEnv),
    pi: findBinaryOnPath('pi', effectiveEnv),
    omp: findBinaryOnPath('omp', effectiveEnv),
    opencode: findBinaryOnPath('opencode', effectiveEnv),
    kilo: findBinaryOnPath('kilo', effectiveEnv),
  };

  const opts = { env: effectiveEnv, dryRun, noPull, antigravityMode };
  const results = [
    syncClaudeCode(bins.claude, home, version, commitSha, opts),
    syncCodex(bins.codex, home, version, opts),
    syncGrok(bins.grok, home, version, commitSha, opts),
    syncAntigravity(bins.agy, home, version, opts),
    syncGeminiCli(bins.gemini, home, version, opts),
    syncCopilotCli(bins.copilot, home, version, opts),
    syncPi(bins, home, version, opts),
    syncOpenCode(bins, home, version, opts),
    syncCursorHarness({ rootDir: ROOT, pluginId: 'measureup', version, env: effectiveEnv, home, dryRun, syncItems: SYNC_ITEMS }),
  ];

  const registry = registerPersonaPresence({
    rootDir: options.rootDir || ROOT,
    env: effectiveEnv,
    home,
    dryRun,
  });

  const tooling = persistToolingConfig(toolingResolved, {
    env: effectiveEnv,
    home,
    dryRun,
  });

  return {
    pluginId: PLUGIN_ID,
    repoSlug: REPO_SLUG,
    version,
    platform: `${process.platform} (${os.arch()})`,
    dryRun,
    noPull,
    antigravityMode,
    results,
    registry,
    tooling,
  };
}

function formatSyncReport(report) {
  const lines = [
    `MeasureUp (Delta Dana / Delta Dave) Hermetic 8-Harness Installer (v${report.version} · ${report.platform}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(92),
  ];
  for (const r of report.results || []) {
    const icon = r.detected ? '✓' : '○';
    const name = String(r.harness || '').padEnd(22, ' ');
    lines.push(`  ${icon} ${name} : ${r.action}`);
  }
  lines.push('─'.repeat(92));
  const detectedCount = (report.results || []).filter((r) => r.detected).length;
  lines.push(
    `  Harnesses synced : ${detectedCount} / ${(report.results || []).length} compatible AI coding harnesses detected`
  );
  if (report.antigravityMode) {
    lines.push(`  Antigravity mode : ${report.antigravityMode}`);
  }
  if (report.registry) {
    const regIcon = report.registry.dryRun ? '○' : '✓';
    lines.push(`  Persona registry : ${regIcon} ${report.registry.action}`);
  }
  if (report.tooling) {
    const toolIcon = report.tooling.dryRun ? '○' : '✓';
    lines.push(`  Tooling policy   : ${toolIcon} ${report.tooling.action}`);
  }
  return lines.join('\n');
}

function printHelp() {
  process.stdout.write(
    [
      'MeasureUp (Delta Dana / Delta Dave) Cross-Platform Hermetic 8-Harness Installer',
      '',
      'Usage:',
      '  node scripts/install-all.js [options]',
      '',
      'Options:',
      '  --dry-run                         Preview detected harnesses and sync actions without writing files',
      '  --json                            Emit machine-readable JSON sync report',
      '  --no-pull                         Skip remote git/CLI pull commands and sync local checkout only',
      '  --sloptimize[=auto|enabled|disabled]',
      '                                    Configure SlopTimize (st) token-savings mode (default: CREW_SLOPTIMIZE_MODE or auto)',
      '  --no-sloptimize                   Disable SlopTimize (st) shell prefixing cleanly',
      '  --graph-nav[=auto|enabled|disabled]',
      '                                    Configure RustyGraphify graph-navigation mode (default: CREW_GRAPH_NAVIGATION_MODE or auto)',
      '  --no-graph-nav                    Disable graph-navigation lazy-load cleanly',
      '  --antigravity-mode=<skills|agents>',
      '                                    Configure Antigravity 1x skills vs 4x custom agents mode (default: CREW_ANTIGRAVITY_MODE or skills)',
      '  --antigravity-skills              Shortcut for --antigravity-mode=skills (1x quota mode)',
      '  --antigravity-agents              Shortcut for --antigravity-mode=agents (native 4x custom agents)',
      '  --help, -h                        Show this help message',
      '',
    ].join('\n')
  );
}

if (require.main === module) {
  let cliOpts;
  try {
    cliOpts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(2);
  }
  if (cliOpts.help) {
    printHelp();
    process.exit(0);
  }

  let report;
  try {
    report = syncAllHarnesses({
      dryRun: cliOpts.dryRun,
      noPull: cliOpts.noPull,
      pull: !cliOpts.noPull && !cliOpts.dryRun,
      sloptimizeMode: cliOpts.sloptimizeMode,
      graphNavigationMode: cliOpts.graphNavigationMode,
      antigravityMode: cliOpts.antigravityMode,
    });
  } catch (err) {
    process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
    process.exit(1);
  }
  if (cliOpts.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    process.stdout.write(formatSyncReport(report) + '\n');
  }
}

module.exports = {
  syncCursorHarness,
  mergeCursorHooksJson,
  normalizeAntigravityMode,
  resolveAntigravityMode,
  applyAntigravityPluginMode,
  syncAntigravityGlobalRule,
  syncAntigravity,
  PLUGIN_ID,
  REPO_SLUG,
  REPO_URL,
  REPO_GIT_URL,
  SYNC_ITEMS,
  SAFE_PLUGIN_ID_RE,
  PERSONA_ID_RE,
  MAX_DESCRIPTOR_BYTES,
  MAX_PRESENCE_LINE_BYTES,
  VALID_TOOLING_MODES,
  normalizeToolingMode,
  resolveCrewConfigDir,
  resolveMeasureUpConfigPath,
  readCrewRegistryTooling,
  resolveToolingOptions,
  persistToolingConfig,
  parseCliArgs,
  readAndValidatePersonaManifest,
  registerPersonaPresence,
  findBinaryOnPath,
  resolveCmdShim,
  buildSafeSpawnSpec,
  scrubChildEnv,
  runCliSafe,
  mergeGrokEnabledPluginsToml,
  pruneSupersededCacheVersions,
  syncAllHarnesses,
  formatSyncReport,
};
