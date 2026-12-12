#!/usr/bin/env node
'use strict';
/**
 * Zero-dependency, zero-token daily (24-hour) solo auto-update checker & CLI-harness
 * updater for MeasureUp (Delta Dana / Delta Dave).
 *
 * Contract & Safety Guarantees:
 *   1. Defers to CrewFlashMob when installed (`$CREW_CONFIG_DIR/registry/personas/flashmob.json`
 *      exists AND `$CREW_CONFIG_DIR/auto-update.json` does not disable `enabled`/`updatePersonas`),
 *      returning `status: "deferred_to_flashmob"` with zero race or duplication.
 *   2. Persists state atomically (`0o600`, fail-closed `lstatSync` symlink checks) in
 *      `$CREW_CONFIG_DIR/auto-update/measureup.json` with an exclusive `wx` lockfile
 *      (`$CREW_CONFIG_DIR/auto-update/measureup.lock`, 5-minute stale guard).
 *      Default `intervalHours = 24` (configurable `1..168`; disableable via `CREW_AUTO_UPDATE=0`,
 *      `MEASUREUP_AUTO_UPDATE=0`, or persisted config).
 *   3. Fast (<1 ms) non-blocking trigger (`maybeSpawnBackgroundUpdateCheck`) for lightweight
 *      hooks (`hooks/session-start.js`): spawns a detached `unref()`'d background updater ONLY
 *      when >= `intervalHours` elapsed, inside a CLI harness (never Crew Desktop `CREW_APP=1`),
 *      not in `NODE_TEST_CONTEXT`, not deferred to CrewFlashMob, and not under `CREW_ENCLAVE=1`
 *      or `CREW_NO_NETWORK=1`. Emits 0 extra stdout bytes during normal turns.
 *   4. Queries `https://api.github.com/repos/openasocket/MeasureUp/releases/latest` (HTTPS-only,
 *      strict semver tag validation, 5s timeout, <=256 KiB body cap, hardened `git ls-remote`
 *      fallback). Never overwrites a dirty local git worktree (reports `update_available`).
 *      For standalone installs, shallow-clones `v<latest>` into a private temp dir with hardened
 *      git flags (`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.symlinks=false`,
 *      `protocol.file.allow=never`, `shell: false`), verifies manifest versions match the tag,
 *      and syncs the installed harness copy.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const {
  isPlainObject,
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  resolveCrewConfigDir,
} = require('./fs-safe');

const ROOT = path.resolve(__dirname, '..');
const PERSONA_ID = 'measureup';
const REPO_SLUG = 'openasocket/MeasureUp';
const REPO_GIT_URL = `https://github.com/${REPO_SLUG}.git`;
const GITHUB_LATEST_RELEASE_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
const SELF_CLI_PATH = path.join(__dirname, 'auto-update.js');

const AUTO_UPDATE_SCHEMA_VERSION = 1;
const DEFAULT_INTERVAL_HOURS = 24;
const MIN_INTERVAL_HOURS = 1;
const MAX_INTERVAL_HOURS = 168;
const MAX_STATE_FILE_BYTES = 16 * 1024;
const MAX_FLASHMOB_CONFIG_BYTES = 16 * 1024;
const MAX_GITHUB_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 5000;
const DEFAULT_GIT_TIMEOUT_MS = 20000;
const DEFAULT_INSTALL_TIMEOUT_MS = 45000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const MAX_AUTO_UPDATE_CLI_BYTES = 8192;

const CLI_HARNESS_IDS = Object.freeze(
  new Set([
    'claude',
    'codex',
    'antigravity',
    'grok',
    'gemini',
    'copilot',
    'pi',
    'opencode',
    'cursor',
  ])
);

const VALID_HARNESS_IDS = Object.freeze(new Set([...CLI_HARNESS_IDS, 'crew']));

const ENV_HARNESS_PROBES = Object.freeze([
  { host: 'crew', vars: ['CREW_APP', 'CREW_ACTIVE_PERSONA'] },
  {
    host: 'antigravity',
    vars: [
      'ANTIGRAVITY_CLI',
      'AGY_SESSION_ID',
      'ANTIGRAVITY_SESSION_ID',
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_AGENT',
      'AGY_CONFIG_DIR',
    ],
  },
  { host: 'claude', vars: ['CLAUDE_PLUGIN_ROOT', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'] },
  { host: 'codex', vars: ['CODEX_THREAD_ID', 'CODEX_SANDBOX', 'CODEX_CI'] },
  { host: 'grok', vars: ['GROK_SESSION_ID', 'GROK_HOOK_EVENT', 'GROK_WORKSPACE_ROOT', 'GROK_LEADER_SOCKET'] },
  { host: 'cursor', vars: ['CURSOR_PLUGIN_ROOT', 'CURSOR_AGENT', 'CURSOR_TRACE_ID'] },
  { host: 'gemini', vars: ['GEMINI_CLI', 'GEMINI_EXTENSION_DIR'] },
  { host: 'copilot', vars: ['COPILOT_CLI', 'GITHUB_COPILOT_CLI'] },
  { host: 'opencode', vars: ['OPENCODE', 'OPENCODE_SESSION_ID'] },
  { host: 'pi', vars: ['PI_CODING_AGENT', 'OMP_SESSION_ID'] },
]);

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'protocol.file.allow=never',
]);

const DANGEROUS_CHILD_ENV_VARS = Object.freeze([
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
]);

const VALID_SEMVER_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;

function scrubChildEnv(baseEnv = process.env) {
  const safe = { ...(baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env) };
  for (const key of DANGEROUS_CHILD_ENV_VARS) {
    delete safe[key];
  }
  safe.GIT_CONFIG_NOSYSTEM = '1';
  safe.GIT_TERMINAL_PROMPT = '0';
  return safe;
}

function normalizeSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = VALID_SEMVER_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const pre = match[4] ? `-${match[4]}` : '';
  return `${major}.${minor}.${patch}${pre}`;
}

function parseSemverParts(raw) {
  const norm = normalizeSemver(raw);
  if (!norm) return null;
  const match = VALID_SEMVER_RE.exec(norm);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] || '',
  };
}

/**
 * Compare two semver strings (`a` vs `b`).
 * Returns 1 if a > b, -1 if a < b, 0 if equal, or null if either is invalid.
 */
function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (!pa.prerelease && pb.prerelease) return 1;
  if (pa.prerelease && !pb.prerelease) return -1;
  if (pa.prerelease === pb.prerelease) return 0;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

function parseIntervalHours(raw, fallback = DEFAULT_INTERVAL_HOURS) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < MIN_INTERVAL_HOURS || n > MAX_INTERVAL_HOURS) {
    throw new Error(
      `Invalid auto-update interval "${raw}": expected integer hours between ${MIN_INTERVAL_HOURS} and ${MAX_INTERVAL_HOURS}`
    );
  }
  return n;
}

function parseEnvBool(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return null;
}

function hasNonEmptyEnv(env, name) {
  return Boolean(env && env[name] !== undefined && String(env[name]).trim() !== '');
}

function sanitizeShortText(raw, maxLen = 160) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : `${cleaned.slice(0, maxLen - 1)}…`;
}

function readManifestVersionSafe(filePath, stopDir, label = 'manifest') {
  try {
    assertNoAncestorSymlinks(filePath, label, stopDir);
    const st = assertNotSymlinkIfExists(filePath, label);
    if (!st || !st.isFile() || st.size <= 0 || st.size > 65536) return null;
    const raw = readRegularFileBounded(filePath, 65536, label, stopDir);
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) return null;
    return normalizeSemver(parsed.version);
  } catch {
    return null;
  }
}

function readInstalledVersion(rootDir = ROOT) {
  const resolved = path.resolve(rootDir);
  return (
    readManifestVersionSafe(path.join(resolved, 'package.json'), resolved, 'package.json') ||
    readManifestVersionSafe(path.join(resolved, 'crew-persona.json'), resolved, 'crew-persona.json') ||
    readManifestVersionSafe(path.join(resolved, 'plugin.json'), resolved, 'plugin.json') ||
    '0.0.0'
  );
}

function isEnclaveOrNoNetwork(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  return (
    parseEnvBool(safeEnv.CREW_ENCLAVE) === true ||
    parseEnvBool(safeEnv.CREW_NO_NETWORK) === true
  );
}

function isCrewDesktopEnv(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  if (!hasNonEmptyEnv(safeEnv, 'CREW_APP')) return false;
  return parseEnvBool(safeEnv.CREW_APP) !== false;
}

function detectRuntimeHarness(env = process.env, explicitHarness = null) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;

  // Crew Desktop (`CREW_APP=1`) is never a CLI harness unless explicitly overridden.
  if (isCrewDesktopEnv(safeEnv) && !explicitHarness) {
    return { host: 'crew', source: 'env:CREW_APP' };
  }

  if (explicitHarness !== null && explicitHarness !== undefined && String(explicitHarness).trim() !== '') {
    const val = String(explicitHarness).trim().toLowerCase();
    if (val !== 'auto') {
      if (!VALID_HARNESS_IDS.has(val)) {
        throw new Error(`Invalid harness: unsupported harness '${val}'`);
      }
      return { host: val, source: 'explicit' };
    }
  }

  if (hasNonEmptyEnv(safeEnv, 'CREW_HARNESS')) {
    const val = String(safeEnv.CREW_HARNESS).trim().toLowerCase();
    if (val && val !== 'auto') {
      if (!VALID_HARNESS_IDS.has(val)) {
        throw new Error(`Invalid CREW_HARNESS: unsupported harness '${val}'`);
      }
      return { host: val, source: 'env:CREW_HARNESS' };
    }
  }

  for (const probe of ENV_HARNESS_PROBES) {
    for (const varName of probe.vars) {
      if (hasNonEmptyEnv(safeEnv, varName)) {
        if (varName === 'CREW_APP' && parseEnvBool(safeEnv[varName]) === false) {
          continue;
        }
        return { host: probe.host, source: `env:${varName}` };
      }
    }
  }

  return { host: 'unknown', source: 'undetected' };
}

function isRunningInCliHarness(env = process.env, explicitHarness = null) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  if (isCrewDesktopEnv(safeEnv)) {
    return { isCliHarness: false, harness: 'crew', source: 'env:CREW_APP' };
  }
  let detected;
  try {
    detected = detectRuntimeHarness(safeEnv, explicitHarness);
  } catch {
    return { isCliHarness: false, harness: 'unknown', source: 'invalid' };
  }
  const host = detected && detected.host ? String(detected.host).toLowerCase() : 'unknown';
  const isCliHarness = CLI_HARNESS_IDS.has(host);
  return {
    isCliHarness,
    harness: host,
    source: (detected && detected.source) || 'none',
  };
}

function resolveAutoUpdatePaths(env = process.env) {
  const cfgDir = resolveCrewConfigDir(env);
  const autoUpdateDir = path.join(cfgDir, 'auto-update');
  return {
    cfgDir,
    autoUpdateDir,
    statePath: path.join(autoUpdateDir, `${PERSONA_ID}.json`),
    lockPath: path.join(autoUpdateDir, `${PERSONA_ID}.lock`),
    flashmobRegistryPath: path.join(cfgDir, 'registry', 'personas', 'flashmob.json'),
    flashmobAutoUpdatePath: path.join(cfgDir, 'auto-update.json'),
  };
}

/**
 * Determine whether MeasureUp must defer self-updating to CrewFlashMob's 8h updater.
 *
 * Defers ONLY when:
 *   1. `$CREW_CONFIG_DIR/registry/personas/flashmob.json` exists as a regular non-symlink file, AND
 *   2. CrewFlashMob auto-update is enabled with persona updates enabled
 *      (`$CREW_CONFIG_DIR/auto-update.json` does not set `enabled: false` or `updatePersonas: false`,
 *      and `CREW_AUTO_UPDATE_PERSONAS` is not explicitly false).
 */
function shouldDeferToFlashMob(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const { cfgDir, flashmobRegistryPath, flashmobAutoUpdatePath } = resolveAutoUpdatePaths(safeEnv);

  try {
    assertNoAncestorSymlinks(flashmobRegistryPath, 'flashmob registry', cfgDir);
    const regSt = assertNotSymlinkIfExists(flashmobRegistryPath, 'flashmob registry');
    if (!regSt || !regSt.isFile()) {
      return { defer: false, reason: 'flashmob_not_installed' };
    }
  } catch {
    return { defer: false, reason: 'flashmob_registry_unreadable' };
  }

  let cfmEnabled = true;
  let cfmUpdatePersonas = true;
  try {
    assertNoAncestorSymlinks(flashmobAutoUpdatePath, 'flashmob auto-update config', cfgDir);
    const cfgSt = assertNotSymlinkIfExists(flashmobAutoUpdatePath, 'flashmob auto-update config');
    if (cfgSt && cfgSt.isFile() && cfgSt.size > 0 && cfgSt.size <= MAX_FLASHMOB_CONFIG_BYTES) {
      const raw = readRegularFileBounded(
        flashmobAutoUpdatePath,
        MAX_FLASHMOB_CONFIG_BYTES,
        'flashmob auto-update config',
        cfgDir
      );
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) {
        if (typeof parsed.enabled === 'boolean') cfmEnabled = parsed.enabled;
        if (typeof parsed.updatePersonas === 'boolean') cfmUpdatePersonas = parsed.updatePersonas;
      }
    }
  } catch {
    // Reject symlinked or unreadable config fail-closed by not silently deferring on a symlink attack
    try {
      const st = fs.lstatSync(flashmobAutoUpdatePath);
      if (st.isSymbolicLink()) {
        return { defer: false, reason: 'flashmob_config_symlink' };
      }
    } catch {
      // ENOENT or inaccessible -> CrewFlashMob defaults (enabled: true, updatePersonas: true) apply
    }
  }

  if (parseEnvBool(safeEnv.CREW_AUTO_UPDATE) === false) {
    cfmEnabled = false;
  }
  const envPersonas = parseEnvBool(safeEnv.CREW_AUTO_UPDATE_PERSONAS);
  if (envPersonas === false) {
    cfmUpdatePersonas = false;
  } else if (envPersonas === true) {
    cfmUpdatePersonas = true;
  }

  if (!cfmEnabled) {
    return { defer: false, reason: 'flashmob_auto_update_disabled' };
  }
  if (!cfmUpdatePersonas) {
    return { defer: false, reason: 'flashmob_personas_disabled' };
  }
  return { defer: true, reason: 'deferred_to_flashmob' };
}

function defaultAutoUpdateState(rootDir = ROOT) {
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    personaId: PERSONA_ID,
    enabled: true,
    intervalHours: DEFAULT_INTERVAL_HOURS,
    installedVersion: readInstalledVersion(rootDir),
    latestVersion: null,
    lastCheckedAt: null,
    lastCheckStatus: 'idle',
    lastUpdatedAt: null,
    lastUpdatedFrom: null,
    lastHarness: null,
    lastError: null,
    sourceRepo: REPO_SLUG,
  };
}

function readAutoUpdateState(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const defaults = defaultAutoUpdateState(rootDir);
  const { cfgDir, statePath } = resolveAutoUpdatePaths(env);

  let merged = { ...defaults };
  try {
    assertNoAncestorSymlinks(statePath, 'measureup auto-update state', cfgDir);
    const st = assertNotSymlinkIfExists(statePath, 'measureup auto-update state');
    if (st && st.isFile() && st.size > 0 && st.size <= MAX_STATE_FILE_BYTES) {
      const raw = readRegularFileBounded(
        statePath,
        MAX_STATE_FILE_BYTES,
        'measureup auto-update state',
        cfgDir
      );
      const parsed = JSON.parse(raw);
      if (isPlainObject(parsed)) {
        const intervalHours =
          Number.isInteger(parsed.intervalHours) &&
          parsed.intervalHours >= MIN_INTERVAL_HOURS &&
          parsed.intervalHours <= MAX_INTERVAL_HOURS
            ? parsed.intervalHours
            : DEFAULT_INTERVAL_HOURS;
        merged = {
          ...defaults,
          enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
          intervalHours,
          installedVersion: defaults.installedVersion,
          latestVersion: normalizeSemver(parsed.latestVersion),
          lastCheckedAt:
            typeof parsed.lastCheckedAt === 'string' && parsed.lastCheckedAt.trim()
              ? parsed.lastCheckedAt.trim()
              : null,
          lastCheckStatus:
            typeof parsed.lastCheckStatus === 'string' && parsed.lastCheckStatus.trim()
              ? sanitizeShortText(parsed.lastCheckStatus, 40)
              : 'idle',
          lastUpdatedAt:
            typeof parsed.lastUpdatedAt === 'string' && parsed.lastUpdatedAt.trim()
              ? parsed.lastUpdatedAt.trim()
              : null,
          lastUpdatedFrom: normalizeSemver(parsed.lastUpdatedFrom),
          lastHarness:
            typeof parsed.lastHarness === 'string' && parsed.lastHarness.trim()
              ? sanitizeShortText(parsed.lastHarness, 32)
              : null,
          lastError: sanitizeShortText(parsed.lastError, 160),
        };
      }
    }
  } catch {
    // Fail open to safe defaults if state is absent or unreadable
  }

  // Env kill-switches (`CREW_AUTO_UPDATE=0|false|off`, `MEASUREUP_AUTO_UPDATE=0|false|off`)
  if (parseEnvBool(env.CREW_AUTO_UPDATE) === false || parseEnvBool(env.MEASUREUP_AUTO_UPDATE) === false) {
    merged.enabled = false;
  }

  return merged;
}

function writeAutoUpdateState(nextState, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const { cfgDir, autoUpdateDir, statePath } = resolveAutoUpdatePaths(env);

  assertNoAncestorSymlinks(autoUpdateDir, 'measureup auto-update dir', cfgDir);
  fs.mkdirSync(autoUpdateDir, { recursive: true, mode: 0o700 });
  assertNoAncestorSymlinks(statePath, 'measureup auto-update state', cfgDir);
  assertNotSymlinkIfExists(statePath, 'measureup auto-update state');

  const defaults = defaultAutoUpdateState(rootDir);
  const src = isPlainObject(nextState) ? nextState : {};
  const payload = {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    personaId: PERSONA_ID,
    enabled: typeof src.enabled === 'boolean' ? src.enabled : defaults.enabled,
    intervalHours: parseIntervalHours(src.intervalHours, defaults.intervalHours),
    installedVersion: normalizeSemver(src.installedVersion) || defaults.installedVersion,
    latestVersion: normalizeSemver(src.latestVersion),
    lastCheckedAt:
      typeof src.lastCheckedAt === 'string' && src.lastCheckedAt.trim() ? src.lastCheckedAt.trim() : null,
    lastCheckStatus: sanitizeShortText(src.lastCheckStatus, 40) || 'idle',
    lastUpdatedAt:
      typeof src.lastUpdatedAt === 'string' && src.lastUpdatedAt.trim() ? src.lastUpdatedAt.trim() : null,
    lastUpdatedFrom: normalizeSemver(src.lastUpdatedFrom),
    lastHarness: sanitizeShortText(src.lastHarness, 32),
    lastError: sanitizeShortText(src.lastError, 160),
    sourceRepo: REPO_SLUG,
  };

  writeAtomicNoFollow(
    statePath,
    `${JSON.stringify(payload, null, 2)}\n`,
    'measureup auto-update state',
    0o600,
    cfgDir
  );
  return payload;
}

function updateAutoUpdateConfig(patch = {}, options = {}) {
  const current = readAutoUpdateState(options);
  const next = { ...current };
  if (patch.toggle === true) {
    next.enabled = !current.enabled;
  } else if (typeof patch.enabled === 'boolean') {
    next.enabled = patch.enabled;
  }
  if (patch.intervalHours !== undefined) {
    next.intervalHours = parseIntervalHours(patch.intervalHours, current.intervalHours);
  }
  return writeAutoUpdateState(next, options);
}

function isUpdateCheckDue(state, nowMs = Date.now()) {
  const s = isPlainObject(state) ? state : defaultAutoUpdateState();
  const intervalHours =
    Number.isInteger(s.intervalHours) &&
    s.intervalHours >= MIN_INTERVAL_HOURS &&
    s.intervalHours <= MAX_INTERVAL_HOURS
      ? s.intervalHours
      : DEFAULT_INTERVAL_HOURS;
  const intervalMs = intervalHours * 60 * 60 * 1000;

  if (!s.enabled) {
    return { due: false, reason: 'disabled', intervalMs, nextCheckAt: null };
  }
  if (!s.lastCheckedAt) {
    return { due: true, reason: 'never_checked', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const lastMs = Date.parse(s.lastCheckedAt);
  if (!Number.isFinite(lastMs)) {
    return { due: true, reason: 'invalid_timestamp', intervalMs, nextCheckAt: new Date(nowMs).toISOString() };
  }
  const nextMs = lastMs + intervalMs;
  if (nowMs >= nextMs) {
    return { due: true, reason: 'interval_elapsed', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
  }
  return { due: false, reason: 'not_due', intervalMs, nextCheckAt: new Date(nextMs).toISOString() };
}

function tryAcquireUpdateLock(lockPath, cfgDir, nowMs = Date.now()) {
  try {
    const dir = path.dirname(lockPath);
    assertNoAncestorSymlinks(dir, 'measureup auto-update dir', cfgDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertNoAncestorSymlinks(lockPath, 'measureup auto-update lock', cfgDir);
    const existing = assertNotSymlinkIfExists(lockPath, 'measureup auto-update lock');
    if (existing && existing.isFile()) {
      const ageMs = nowMs - existing.mtimeMs;
      if (ageMs < LOCK_STALE_MS) {
        return null;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return null;
      }
    }
    const fd = fs.openSync(lockPath, 'wx', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date(nowMs).toISOString() }));
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try {
        const st = fs.lstatSync(lockPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Ignore cleanup races
      }
    };
  } catch {
    return null;
  }
}

function fetchJsonHttps(
  urlString,
  { timeoutMs = DEFAULT_HTTP_TIMEOUT_MS, userAgent = 'measureup' } = {},
  redirectsLeft = 3
) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(new Error(`Invalid URL: ${err.message}`));
      return;
    }
    if (parsedUrl.protocol !== 'https:') {
      reject(new Error('Refusing non-HTTPS update check URL'));
      return;
    }

    const https = require('node:https');
    const req = https.get(
      parsedUrl,
      {
        headers: {
          'User-Agent': userAgent,
          Accept: 'application/vnd.github+json',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (
          (status === 301 || status === 302 || status === 307 || status === 308) &&
          res.headers.location &&
          redirectsLeft > 0
        ) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsedUrl);
          } catch (err) {
            reject(new Error(`Invalid redirect URL: ${err.message}`));
            return;
          }
          if (nextUrl.protocol !== 'https:') {
            reject(new Error('Refusing non-HTTPS redirect during update check'));
            return;
          }
          fetchJsonHttps(nextUrl.toString(), { timeoutMs, userAgent }, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status} from release check`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_GITHUB_RESPONSE_BYTES) {
            req.destroy(new Error('Release metadata exceeded 256 KiB cap'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const text = Buffer.concat(chunks, total).toString('utf8');
            resolve(JSON.parse(text));
          } catch (err) {
            reject(new Error(`Invalid release JSON: ${err.message}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Release check timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
  });
}

function runGitSync(args, { cwd, env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: scrubChildEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 512 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : res && res.error ? res.error.message : '',
  };
}

function fetchLatestVersionViaGitTags({ env = process.env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const res = runGitSync(['ls-remote', '--tags', '--refs', REPO_GIT_URL, 'v*'], { env, timeoutMs });
  if (!res.ok) return null;
  let best = null;
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('refs/tags/');
    if (idx < 0) continue;
    const tag = line.slice(idx + 'refs/tags/'.length).trim();
    const ver = normalizeSemver(tag);
    if (!ver) continue;
    if (ver.includes('-')) continue;
    if (!best || compareSemver(ver, best) > 0) {
      best = ver;
    }
  }
  return best;
}

async function fetchLatestReleaseVersion(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const installedVersion = opts.installedVersion || readInstalledVersion(opts.rootDir || ROOT);
  const timeoutMs =
    Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_HTTP_TIMEOUT_MS;
  const fetchJson = typeof opts.fetchJson === 'function' ? opts.fetchJson : fetchJsonHttps;

  try {
    const body = await fetchJson(GITHUB_LATEST_RELEASE_URL, {
      timeoutMs,
      userAgent: `measureup/${installedVersion}`,
    });
    const ver = normalizeSemver(body && (body.tag_name || body.name));
    if (ver) {
      return { ok: true, version: ver, source: 'github-releases' };
    }
    return { ok: false, version: null, error: 'Latest release did not contain a valid semver tag' };
  } catch (httpErr) {
    if (opts.disableGitFallback) {
      return {
        ok: false,
        version: null,
        error: sanitizeShortText(httpErr && httpErr.message ? httpErr.message : String(httpErr), 140),
      };
    }
    const gitVer = fetchLatestVersionViaGitTags({
      env: opts.env || process.env,
      timeoutMs: Math.max(timeoutMs, 10000),
    });
    if (gitVer) {
      return { ok: true, version: gitVer, source: 'git-tags' };
    }
    return {
      ok: false,
      version: null,
      error: sanitizeShortText(httpErr && httpErr.message ? httpErr.message : String(httpErr), 140),
    };
  }
}

function runInstallAllScript(
  installScriptPath,
  { cwd, env, harness = null, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS } = {}
) {
  const resolvedRoot = path.resolve(cwd);
  assertNoAncestorSymlinks(installScriptPath, 'install-all.js', resolvedRoot);
  const st = assertNotSymlinkIfExists(installScriptPath, 'install-all.js');
  if (!st || !st.isFile()) {
    return { ok: false, status: 1, stdout: '', stderr: 'scripts/install-all.js missing or invalid' };
  }

  const args = [installScriptPath, '--no-pull'];
  const cleanHarness = typeof harness === 'string' ? harness.trim().toLowerCase() : '';
  if (cleanHarness && CLI_HARNESS_IDS.has(cleanHarness)) {
    args.push('--harness', cleanHarness);
  }

  const res = spawnSync(process.execPath, args, {
    cwd: resolvedRoot,
    env: scrubChildEnv(env),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: Boolean(res && !res.error && res.status === 0),
    status: res && typeof res.status === 'number' ? res.status : 1,
    stdout: res && typeof res.stdout === 'string' ? res.stdout : '',
    stderr: res && typeof res.stderr === 'string' ? res.stderr : res && res.error ? res.error.message : '',
  };
}

function verifyClonedManifestVersion(cloneDir, expectedVer) {
  const pkgVer = readManifestVersionSafe(path.join(cloneDir, 'package.json'), cloneDir, 'package.json');
  if (pkgVer !== expectedVer) {
    return {
      ok: false,
      installedVersion: pkgVer || '0.0.0',
      error: `Cloned tag v${expectedVer} package.json version mismatch (${pkgVer || 'missing'})`,
    };
  }
  const personaPath = path.join(cloneDir, 'crew-persona.json');
  const personaSt = assertNotSymlinkIfExists(personaPath, 'crew-persona.json');
  if (personaSt && personaSt.isFile()) {
    const personaVer = readManifestVersionSafe(personaPath, cloneDir, 'crew-persona.json');
    if (personaVer !== expectedVer) {
      return {
        ok: false,
        installedVersion: personaVer || '0.0.0',
        error: `Cloned tag v${expectedVer} crew-persona.json version mismatch (${personaVer || 'missing'})`,
      };
    }
  }
  return { ok: true, installedVersion: pkgVer };
}

function applyMeasureUpUpdate({
  latestVersion,
  rootDir = ROOT,
  env = process.env,
  harness = null,
  repoGitUrl = REPO_GIT_URL,
  gitRunner = runGitSync,
  installRunner = runInstallAllScript,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const hasGitDir = fs.existsSync(path.join(resolvedRoot, '.git'));

  // Strategy 1: In-place fast-forward update when running from a git checkout
  if (hasGitDir) {
    const branchRes = gitRunner(['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: resolvedRoot,
      env,
      timeoutMs: 3000,
    });
    const statusRes = gitRunner(['status', '--porcelain'], {
      cwd: resolvedRoot,
      env,
      timeoutMs: 3000,
    });
    const remotesRes = gitRunner(['remote'], {
      cwd: resolvedRoot,
      env,
      timeoutMs: 3000,
    });
    const remotes = remotesRes.ok
      ? remotesRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    // Never overwrite any dirty local git worktree
    if (!statusRes.ok || statusRes.stdout.trim() !== '') {
      return {
        ok: false,
        skippedDirtyWorktree: true,
        error: 'Local git checkout has uncommitted changes; skipping automatic git pull',
      };
    }

    if (branchRes.ok && branchRes.stdout.trim() === 'main' && remotes.includes('origin')) {
      const pullRes = gitRunner(['pull', '--ff-only', 'origin', 'main', '--tags'], {
        cwd: resolvedRoot,
        env,
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
      });
      if (!pullRes.ok) {
        return {
          ok: false,
          error: sanitizeShortText(pullRes.stderr || 'git pull --ff-only failed', 140),
        };
      }
      const installScript = path.join(resolvedRoot, 'scripts', 'install-all.js');
      const syncRes = installRunner(installScript, { cwd: resolvedRoot, env, harness });
      if (!syncRes.ok) {
        return {
          ok: false,
          error: sanitizeShortText(syncRes.stderr || 'install-all sync failed', 140),
        };
      }
      return {
        ok: true,
        method: 'git-ff-install',
        installedVersion: readInstalledVersion(resolvedRoot),
      };
    }
  }

  // Strategy 2: Standalone/cached install — shallow-clone v<latest> into a private temp dir,
  // verify manifest version matches tag, and sync the installed harness copy.
  const safeVer = normalizeSemver(latestVersion);
  if (!safeVer) {
    return { ok: false, error: 'Invalid target version for standalone update' };
  }
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `measureup-auto-update-${crypto.randomBytes(4).toString('hex')}-`)
  );
  try {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmpDir, 0o700);
      } catch {
        // best-effort private permissions
      }
    }
    const cloneDir = path.join(tmpDir, 'repo');
    const cloneRes = gitRunner(
      ['clone', '--depth', '1', '--branch', `v${safeVer}`, repoGitUrl, cloneDir],
      { cwd: tmpDir, env, timeoutMs: DEFAULT_GIT_TIMEOUT_MS }
    );
    if (!cloneRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(cloneRes.stderr || `git clone v${safeVer} failed`, 140),
      };
    }
    const manifestCheck = verifyClonedManifestVersion(cloneDir, safeVer);
    if (!manifestCheck.ok) {
      return { ok: false, error: manifestCheck.error };
    }
    const installScript = path.join(cloneDir, 'scripts', 'install-all.js');
    const syncRes = installRunner(installScript, { cwd: cloneDir, env, harness });
    if (!syncRes.ok) {
      return {
        ok: false,
        error: sanitizeShortText(syncRes.stderr || 'install-all sync failed', 140),
      };
    }
    return {
      ok: true,
      method: 'release-clone-install',
      installedVersion: manifestCheck.installedVersion,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Check for MeasureUp updates (every `intervalHours`, default 24h) and apply automatically
 * when running solo inside a CLI harness, deferring to CrewFlashMob when installed and active.
 */
async function checkAndMaybeAutoUpdate(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const force = Boolean(opts.force);
  const checkOnly = Boolean(opts.checkOnly);
  const fetchLatest = typeof opts.fetchLatest === 'function' ? opts.fetchLatest : fetchLatestReleaseVersion;
  const applyUpdate = typeof opts.applyUpdate === 'function' ? opts.applyUpdate : applyMeasureUpUpdate;

  const state = readAutoUpdateState({ env, rootDir });
  const installedVersion = readInstalledVersion(rootDir);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);

  if (!force && !state.enabled) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_disabled',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  if (isEnclaveOrNoNetwork(env)) {
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        lastCheckStatus: 'skipped_enclave',
        lastHarness: harnessInfo.harness,
        lastError: null,
      },
      { env, rootDir }
    );
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'skipped_enclave',
      installedVersion,
      latestVersion: nextState.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state: nextState,
    };
  }

  // Defer to CrewFlashMob's 8h updater when CrewFlashMob is installed & persona updates are enabled
  if (!opts.ignoreFlashMobDeferral) {
    const deferral = shouldDeferToFlashMob(env);
    if (deferral.defer) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          lastCheckStatus: 'deferred_to_flashmob',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: false,
        updated: false,
        deferred: true,
        status: 'deferred_to_flashmob',
        reason: deferral.reason,
        installedVersion,
        latestVersion: nextState.latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }
  }

  const dueInfo = isUpdateCheckDue(state, nowMs);
  if (!force && !dueInfo.due) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: state.lastCheckStatus || 'not_due',
      reason: dueInfo.reason,
      nextCheckAt: dueInfo.nextCheckAt,
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  const { cfgDir, lockPath } = resolveAutoUpdatePaths(env);
  const releaseLock = tryAcquireUpdateLock(lockPath, cfgDir, nowMs);
  if (!releaseLock) {
    return {
      ok: true,
      checked: false,
      updated: false,
      status: 'locked',
      installedVersion,
      latestVersion: state.latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: harnessInfo.isCliHarness,
      state,
    };
  }

  try {
    const latestRes = await fetchLatest({
      installedVersion,
      env,
      rootDir,
      timeoutMs: opts.timeoutMs,
    });
    if (!latestRes || !latestRes.ok || !normalizeSemver(latestRes.version)) {
      const errMsg = sanitizeShortText(
        (latestRes && latestRes.error) || 'Failed to resolve latest release version',
        160
      );
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'error',
          lastHarness: harnessInfo.harness,
          lastError: errMsg,
        },
        { env, rootDir }
      );
      return {
        ok: false,
        checked: true,
        updated: false,
        status: 'error',
        error: errMsg,
        installedVersion,
        latestVersion: nextState.latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    const latestVersion = normalizeSemver(latestRes.version);
    const cmp = compareSemver(latestVersion, installedVersion);

    if (cmp === null || cmp <= 0) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'up_to_date',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        status: 'up_to_date',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    // Newer version is available
    if (checkOnly) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'update_available',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'update_available',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: harnessInfo.isCliHarness,
        state: nextState,
      };
    }

    if (!harnessInfo.isCliHarness && !opts.allowNonCli) {
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'skipped_non_cli',
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: false,
        updateAvailable: true,
        status: 'skipped_non_cli',
        installedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: false,
        state: nextState,
      };
    }

    const applyRes = await applyUpdate({
      installedVersion,
      latestVersion,
      rootDir,
      env,
      harness: harnessInfo.harness,
    });

    if (applyRes && applyRes.ok) {
      const updatedVersion = normalizeSemver(applyRes.installedVersion) || latestVersion;
      const nextState = writeAutoUpdateState(
        {
          ...state,
          installedVersion: updatedVersion,
          latestVersion,
          lastCheckedAt: nowIso,
          lastCheckStatus: 'updated',
          lastUpdatedAt: nowIso,
          lastUpdatedFrom: installedVersion,
          lastHarness: harnessInfo.harness,
          lastError: null,
        },
        { env, rootDir }
      );
      return {
        ok: true,
        checked: true,
        updated: true,
        status: 'updated',
        method: applyRes.method || 'auto',
        previousVersion: installedVersion,
        installedVersion: updatedVersion,
        latestVersion,
        harness: harnessInfo.harness,
        isCliHarness: true,
        state: nextState,
      };
    }

    const applyErr = sanitizeShortText(
      (applyRes && applyRes.error) || 'Failed to apply MeasureUp update',
      160
    );
    const nextStatus = applyRes && applyRes.skippedDirtyWorktree ? 'update_available' : 'error';
    const nextState = writeAutoUpdateState(
      {
        ...state,
        installedVersion,
        latestVersion,
        lastCheckedAt: nowIso,
        lastCheckStatus: nextStatus,
        lastHarness: harnessInfo.harness,
        lastError: applyErr,
      },
      { env, rootDir }
    );
    return {
      ok: nextStatus === 'update_available',
      checked: true,
      updated: false,
      updateAvailable: true,
      status: nextStatus,
      error: applyErr,
      installedVersion,
      latestVersion,
      harness: harnessInfo.harness,
      isCliHarness: true,
      state: nextState,
    };
  } finally {
    releaseLock();
  }
}

/**
 * Fast (<1 ms) non-blocking trigger called from `hooks/session-start.js`.
 * Spawns a detached, `unref()`'d background updater ONLY when:
 *   1. Not in `NODE_TEST_CONTEXT` (unless explicitly allowed)
 *   2. Not in enclave / no-network mode (`CREW_ENCLAVE=1` / `CREW_NO_NETWORK=1`)
 *   3. Not killed by `CREW_AUTO_UPDATE=0` / `MEASUREUP_AUTO_UPDATE=0`
 *   4. Running inside a CLI harness (never Crew Desktop `CREW_APP=1`)
 *   5. Not deferred to CrewFlashMob's 8h updater
 *   6. Enabled and >= `intervalHours` (default 24h) elapsed since `lastCheckedAt`
 *   7. No active (non-stale) lockfile exists
 *
 * Emits strictly 0 bytes to stdout/stderr.
 */
function maybeSpawnBackgroundUpdateCheck(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;

  if (
    env.NODE_TEST_CONTEXT &&
    !opts.allowInTest &&
    parseEnvBool(env.CREW_AUTO_UPDATE_ALLOW_IN_TEST) !== true
  ) {
    return { spawned: false, reason: 'test_context' };
  }
  if (isEnclaveOrNoNetwork(env)) {
    return { spawned: false, reason: 'enclave' };
  }
  if (parseEnvBool(env.CREW_AUTO_UPDATE) === false || parseEnvBool(env.MEASUREUP_AUTO_UPDATE) === false) {
    return { spawned: false, reason: 'disabled' };
  }

  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  if (!harnessInfo.isCliHarness) {
    return { spawned: false, reason: 'non_cli_harness', harness: harnessInfo.harness };
  }

  const deferral = shouldDeferToFlashMob(env);
  if (deferral.defer) {
    return { spawned: false, reason: 'deferred_to_flashmob', status: 'deferred_to_flashmob' };
  }

  const { cfgDir, statePath, lockPath } = resolveAutoUpdatePaths(env);
  try {
    assertNoAncestorSymlinks(statePath, 'measureup auto-update state', cfgDir);
    assertNotSymlinkIfExists(statePath, 'measureup auto-update state');
  } catch {
    return { spawned: false, reason: 'state_error' };
  }

  const state = readAutoUpdateState({ env, rootDir: opts.rootDir || ROOT });
  const due = isUpdateCheckDue(state, nowMs);
  if (!due.due) {
    return { spawned: false, reason: due.reason, nextCheckAt: due.nextCheckAt };
  }

  try {
    assertNoAncestorSymlinks(lockPath, 'measureup auto-update lock', cfgDir);
    const lockSt = assertNotSymlinkIfExists(lockPath, 'measureup auto-update lock');
    if (lockSt && lockSt.isFile() && nowMs - lockSt.mtimeMs < LOCK_STALE_MS) {
      return { spawned: false, reason: 'locked' };
    }
  } catch {
    return { spawned: false, reason: 'lock_error' };
  }

  const cliPath = opts.cliPath || SELF_CLI_PATH;
  const child = spawnFn(
    process.execPath,
    [cliPath, 'check', '--background', '--harness', harnessInfo.harness],
    {
      detached: true,
      stdio: 'ignore',
      env,
      shell: false,
      windowsHide: true,
    }
  );
  if (child && typeof child.unref === 'function') {
    child.unref();
  }
  return { spawned: true, reason: due.reason, harness: harnessInfo.harness };
}

function getAutoUpdateStatusSummary(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const state = readAutoUpdateState({ env, rootDir: opts.rootDir || ROOT });
  const due = isUpdateCheckDue(state, nowMs);
  const harnessInfo = isRunningInCliHarness(env, opts.harness || null);
  const deferral = shouldDeferToFlashMob(env);
  return {
    schemaVersion: AUTO_UPDATE_SCHEMA_VERSION,
    personaId: PERSONA_ID,
    enabled: state.enabled,
    intervalHours: state.intervalHours,
    installedVersion: state.installedVersion,
    latestVersion: state.latestVersion,
    lastCheckedAt: state.lastCheckedAt,
    nextCheckAt: due.nextCheckAt,
    checkDue: !deferral.defer && due.due,
    status: deferral.defer ? 'deferred_to_flashmob' : state.lastCheckStatus,
    deferredToFlashMob: deferral.defer,
    deferralReason: deferral.reason,
    lastUpdatedAt: state.lastUpdatedAt,
    lastUpdatedFrom: state.lastUpdatedFrom,
    lastError: state.lastError,
    harness: harnessInfo.harness,
    isCliHarness: harnessInfo.isCliHarness,
    enclaveBlocked: isEnclaveOrNoNetwork(env),
  };
}

function parseAutoUpdateCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const sub = args[0] && !String(args[0]).startsWith('-') ? String(args[0]).trim().toLowerCase() : 'status';
  const startIdx = args[0] && !String(args[0]).startsWith('-') ? 1 : 0;

  const out = {
    command: sub,
    json: false,
    force: false,
    checkOnly: false,
    background: false,
    allowNonCli: false,
    enable: false,
    disable: false,
    toggle: false,
    intervalHours: undefined,
    harness: null,
    help: false,
  };

  for (let i = startIdx; i < args.length; i += 1) {
    const tok = String(args[i]);
    if (tok === '--help' || tok === '-h') {
      out.help = true;
    } else if (tok === '--json') {
      out.json = true;
    } else if (tok === '--force') {
      out.force = true;
    } else if (tok === '--check-only') {
      out.checkOnly = true;
    } else if (tok === '--background') {
      out.background = true;
    } else if (tok === '--allow-non-cli') {
      out.allowNonCli = true;
    } else if (tok === '--enable') {
      out.enable = true;
    } else if (tok === '--disable') {
      out.disable = true;
    } else if (tok === '--toggle') {
      out.toggle = true;
    } else if (tok === '--interval-hours') {
      out.intervalHours = args[++i];
    } else if (tok.startsWith('--interval-hours=')) {
      out.intervalHours = tok.slice('--interval-hours='.length);
    } else if (tok === '--harness') {
      out.harness = args[++i];
    } else if (tok.startsWith('--harness=')) {
      out.harness = tok.slice('--harness='.length);
    } else {
      throw new Error(`Unknown auto-update option: ${tok}`);
    }
  }

  const toggleFlags = [out.enable, out.disable, out.toggle].filter(Boolean).length;
  if (toggleFlags > 1) {
    throw new Error('Specify at most one of --enable, --disable, or --toggle');
  }
  return out;
}

function formatBoundedJson(payload) {
  const str = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(str, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES) return str;
  const compact = `${JSON.stringify(payload)}\n`;
  if (Buffer.byteLength(compact, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES) return compact;
  return `${JSON.stringify({ ok: Boolean(payload && payload.ok), status: payload && payload.status, truncated: true })}\n`;
}

function formatStatusText(summary) {
  const mode = summary.deferredToFlashMob
    ? 'DEFERRED (owned by CrewFlashMob 8h updater)'
    : summary.enabled
      ? `ENABLED (every ${summary.intervalHours}h)`
      : 'DISABLED';
  const lines = [
    `MeasureUp Solo Auto-Update: ${mode}`,
    `  installed : v${summary.installedVersion}`,
    `  latest    : ${summary.latestVersion ? `v${summary.latestVersion}` : 'unknown'}`,
    `  status    : ${summary.status}`,
    `  harness   : ${summary.harness} (${summary.isCliHarness ? 'CLI' : 'non-CLI'})`,
    `  enclave   : ${summary.enclaveBlocked ? 'blocked' : 'clear'}`,
  ];
  if (summary.lastCheckedAt) lines.push(`  checked   : ${summary.lastCheckedAt}`);
  if (summary.nextCheckAt) lines.push(`  next check: ${summary.nextCheckAt}`);
  if (summary.lastError) lines.push(`  last error: ${summary.lastError}`);
  return `${lines.join('\n')}\n`;
}

function printHelp() {
  return [
    'MeasureUp Solo Daily Auto-Update CLI',
    '',
    'Usage:',
    '  node lib/auto-update.js status [--json] [--harness <id>]',
    '  node lib/auto-update.js check [--force] [--check-only] [--background] [--json] [--harness <id>]',
    '  node lib/auto-update.js config [--enable|--disable|--toggle] [--interval-hours <1..168>] [--json]',
    '',
  ].join('\n');
}

async function runCli(argv = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const rootDir = opts.rootDir || ROOT;
  const parsed = parseAutoUpdateCliArgs(argv);

  if (parsed.help || parsed.command === 'help') {
    return { ok: true, stdout: printHelp(), stderr: '' };
  }

  if (parsed.command === 'status') {
    const summary = getAutoUpdateStatusSummary({ env, rootDir, harness: parsed.harness });
    return {
      ok: true,
      data: summary,
      stdout: parsed.json ? formatBoundedJson(summary) : formatStatusText(summary),
      stderr: '',
    };
  }

  if (parsed.command === 'config') {
    const patch = {};
    if (parsed.enable) patch.enabled = true;
    if (parsed.disable) patch.enabled = false;
    if (parsed.toggle) patch.toggle = true;
    if (parsed.intervalHours !== undefined) {
      patch.intervalHours = parseIntervalHours(parsed.intervalHours);
    }
    const updated = updateAutoUpdateConfig(patch, { env, rootDir });
    const summary = getAutoUpdateStatusSummary({ env, rootDir, harness: parsed.harness });
    return {
      ok: true,
      data: updated,
      stdout: parsed.json ? formatBoundedJson(summary) : formatStatusText(summary),
      stderr: '',
    };
  }

  if (parsed.command === 'check') {
    const res = await checkAndMaybeAutoUpdate({
      env,
      rootDir,
      force: parsed.force,
      checkOnly: parsed.checkOnly,
      allowNonCli: parsed.allowNonCli,
      harness: parsed.harness,
      ...(typeof opts.fetchLatest === 'function' ? { fetchLatest: opts.fetchLatest } : {}),
      ...(typeof opts.applyUpdate === 'function' ? { applyUpdate: opts.applyUpdate } : {}),
      ...(Number.isFinite(opts.nowMs) ? { nowMs: opts.nowMs } : {}),
    });
    if (parsed.background && !parsed.json) {
      return { ok: res.ok !== false, data: res, stdout: '', stderr: '' };
    }
    const summary = getAutoUpdateStatusSummary({ env, rootDir, harness: parsed.harness });
    return {
      ok: res.ok !== false,
      data: res,
      stdout: parsed.json ? formatBoundedJson(res) : formatStatusText(summary),
      stderr: '',
    };
  }

  throw new Error(`Unknown auto-update command: ${parsed.command}`);
}

if (require.main === module) {
  runCli(process.argv.slice(2))
    .then((res) => {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      if (!res.ok) process.exitCode = 1;
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
  PERSONA_ID,
  REPO_SLUG,
  REPO_GIT_URL,
  GITHUB_LATEST_RELEASE_URL,
  AUTO_UPDATE_SCHEMA_VERSION,
  DEFAULT_INTERVAL_HOURS,
  MIN_INTERVAL_HOURS,
  MAX_INTERVAL_HOURS,
  LOCK_STALE_MS,
  MAX_AUTO_UPDATE_CLI_BYTES,
  MAX_GITHUB_RESPONSE_BYTES,
  DEFAULT_HTTP_TIMEOUT_MS,
  CLI_HARNESS_IDS,
  HARDENED_GIT_FLAGS,
  scrubChildEnv,
  readInstalledVersion,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  parseEnvBool,
  isEnclaveOrNoNetwork,
  isCrewDesktopEnv,
  detectRuntimeHarness,
  isRunningInCliHarness,
  resolveAutoUpdatePaths,
  shouldDeferToFlashMob,
  defaultAutoUpdateState,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  tryAcquireUpdateLock,
  fetchJsonHttps,
  fetchLatestVersionViaGitTags,
  fetchLatestReleaseVersion,
  runGitSync,
  runInstallAllScript,
  verifyClonedManifestVersion,
  applyMeasureUpUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
  getAutoUpdateStatusSummary,
  parseAutoUpdateCliArgs,
  runCli,
};
