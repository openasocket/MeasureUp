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
 * MeasureUp (Delta Dana / Delta Dave) Cross-Platform Hermetic 9-Harness Installer & Updater
 *
 * Zero external dependencies (Node >=18 built-ins only; Windows, macOS, Linux).
 * Auto-discovers, syncs, and prunes superseded cache versions across all 9 Crew-compatible
 * AI coding harnesses without clobbering sibling Crew plugins:
 *   1. Claude Code         (~/.claude/plugins + known_marketplaces/installed_plugins/settings.json)
 *   2. OpenAI Codex        (~/.codex/plugins/cache/measureup/measureup/<ver> + config.toml)
 *   3. Grok CLI            (~/.grok/installed-plugins + registry.json + config.toml)
 *   4. Antigravity CLI     (~/.gemini/config/plugins/measureup)
 *   5. Gemini CLI          (~/.gemini/extensions/measureup)
 *   6. GitHub Copilot CLI  (copilot plugin marketplace add / update / install)
 *   7. Pi / Oh My Pi       (pi install / ~/.pi/agent/extensions)
 *   8. OpenCode / Kilo     (~/.config/opencode/plugins/measureup.mjs)
 *   9. Cursor              (~/.cursor/plugins/measureup + rules/agents/hooks.json)
 *
 * Security Hardening (RT-GATE-10):
 *   - Strictly `shell: false` everywhere — zero shell string interpolation.
 *   - `scrubChildEnv` strips dangerous loader/git/shell env vars and sets `GIT_CONFIG_NOSYSTEM=1`.
 *   - `resolveCmdShim` + `buildSafeSpawnSpec` reject `.ps1`, control chars, metacharacters, and
 *     trailing dots/spaces/backslashes on `.cmd`/`.bat` shims, verify realpath containment, and fail closed.
 *   - `lib/fs-safe.js` enforces ancestor/tree symlink checks, bounded `O_NOFOLLOW` reads,
 *     plain-object JSON checks, and atomic `O_CREAT|O_EXCL|O_NOFOLLOW` writes.
 *   - `mergeGrokEnabledPluginsToml` parses single/multi-line `enabled = [...]` arrays with
 *     triple-quoted string awareness and fails closed on unclosed/non-array/invalid entries.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { hasForbiddenDescriptorContent } = require('../hooks/ensemble');
const {
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  readJsonObjectBounded,
  writeAtomicNoFollow,
  appendNoFollow,
  safeCopyTree,
  getHomeDir,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');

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
  '.crew/sparks.example.yaml',
  '.github/copilot-instructions.md',
  '.github/plugin',
  '.grok-plugin',
  '.opencode',
  'pi-extension',
  'agents',
  'skills',
  'hooks',
  'lib',
  'engine',
  'connectors',
  'sparks',
  'assets',
  'favicon.ico',
];

const SAFE_PLUGIN_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PERSONA_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const MAX_DESCRIPTOR_BYTES = 32768;
const MAX_PRESENCE_LINE_BYTES = 4096;
const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_CLAUDE_MD_BYTES = 512 * 1024;
const MAX_SHIM_BYTES = 16384;
const CLAUDE_DEFAULT_IMPORT_LINE = '@~/.claude/CLAUDE.md';
const CLAUDE_BRIDGE_START = '<!-- crew-claude-bridge:start -->';
const CLAUDE_BRIDGE_END = '<!-- crew-claude-bridge:end -->';
const LEGACY_GRAPH_NAV_START = '<!-- crew-graph-nav:start -->';
const LEGACY_GRAPH_NAV_END = '<!-- crew-graph-nav:end -->';
const SAFE_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const TOOLING_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VALID_TOOLING_MODES = new Set(['auto', 'enabled', 'disabled']);
const CANONICAL_HARNESS_IDS = [
  'claude',
  'codex',
  'copilot',
  'grok',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
];
const SUPPORTED_HARNESS_IDS = [...CANONICAL_HARNESS_IDS, 'cursor'];
const SUPPORTED_HARNESS_SET = new Set(SUPPORTED_HARNESS_IDS);
const HARNESS_DISPLAY_LABELS = {
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  copilot: 'GitHub Copilot CLI',
  grok: 'Grok CLI',
  antigravity: 'Antigravity CLI',
  gemini: 'Gemini CLI',
  pi: 'Pi / Oh My Pi',
  opencode: 'OpenCode / Kilo Code',
  cursor: 'Cursor',
};
const SHELL_METACHAR_RE = /[&|;<>^%!`$\r\n\0"'()\t]/;
const CONTROL_CHAR_RE = /[\r\n\0]/;
const CMD_BATCH_EXT_RE = /\.(?:cmd|bat)[\s.]*$/i;
const PS1_EXT_RE = /\.ps1[\s.]*$/i;
const SHIM_TARGET_UNSAFE_RE = /["\r\n\0%!]/;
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

function assertSafeVersion(value, fallback = '0.2.5') {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw || !SAFE_VERSION_RE.test(raw) || raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    return fallback;
  }
  return raw;
}

function readCurrentVersion(rootDir = ROOT) {
  try {
    const pkg = readJsonObjectBounded(
      path.join(rootDir, 'package.json'),
      MAX_DESCRIPTOR_BYTES,
      'package.json'
    );
    return assertSafeVersion(pkg.version, '0.2.5');
  } catch {
    return '0.2.5';
  }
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
    const parsed = readJsonObjectBounded(regPath, MAX_REGISTRY_BYTES, 'crew registry.json');
    const execModel = isPlainObject(parsed.executiveModel) ? parsed.executiveModel : null;
    if (!execModel) return {};
    const ti = isPlainObject(execModel.toolingIntegration) ? execModel.toolingIntegration : {};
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

  assertNoAncestorSymlinks(cfgPath, 'measureup config file');
  const cfgSt = assertNotSymlinkIfExists(cfgPath, 'measureup config file');

  let existing = {};
  if (cfgSt) {
    try {
      existing = readJsonObjectBounded(cfgPath, MAX_DESCRIPTOR_BYTES, 'measureup config.json');
    } catch {
      // Fresh standalone config if unreadable
    }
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
  writeAtomicNoFollow(cfgPath, JSON.stringify(nextCfg, null, 2) + '\n', 'measureup config.json', 0o600);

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

function parseHarnessList(rawValue, flagName = '--harness') {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw new Error(
      `Invalid ${flagName}: expected one or more comma-separated harness IDs (${SUPPORTED_HARNESS_IDS.join(', ')})`
    );
  }
  const parts = rawValue.split(',');
  const parsed = [];
  for (const part of parts) {
    const id = part.trim().toLowerCase();
    if (!id) {
      throw new Error(
        `Invalid ${flagName}: empty harness ID in "${rawValue}" (allowed: ${SUPPORTED_HARNESS_IDS.join(', ')})`
      );
    }
    if (!SUPPORTED_HARNESS_SET.has(id)) {
      throw new Error(
        `Invalid ${flagName} value "${part.trim()}": allowed values are ${SUPPORTED_HARNESS_IDS.join(', ')}`
      );
    }
    parsed.push(id);
  }
  return parsed;
}

function normalizeSelectedHarnesses(harnesses, flagName = '--harness') {
  if (harnesses === undefined || harnesses === null) {
    return null;
  }
  const rawItems =
    typeof harnesses === 'string'
      ? [harnesses]
      : Array.isArray(harnesses)
        ? harnesses
        : null;
  if (!rawItems || rawItems.length === 0) {
    throw new Error(
      `Invalid ${flagName}: expected one or more harness IDs (${SUPPORTED_HARNESS_IDS.join(', ')})`
    );
  }
  const collected = [];
  const seen = new Set();
  for (const item of rawItems) {
    for (const id of parseHarnessList(item, flagName)) {
      if (!seen.has(id)) {
        seen.add(id);
        collected.push(id);
      }
    }
  }
  return collected;
}

function parseCliArgs(argv = []) {
  const opts = {
    help: false,
    dryRun: false,
    json: false,
    pull: false,
    noPull: false,
    noHooks: false,
    mirrorSkills: false,
    harnesses: undefined,
    sloptimizeMode: undefined,
    graphNavigationMode: undefined,
    antigravityMode: undefined,
  };
  const selectedHarnesses = [];
  const seenHarnesses = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--pull') {
      opts.pull = true;
      opts.noPull = false;
    } else if (arg === '--no-pull') {
      opts.noPull = true;
      opts.pull = false;
    } else if (arg === '--no-hooks') {
      opts.noHooks = true;
    } else if (arg === '--mirror-skills') {
      opts.mirrorSkills = true;
    } else if (arg === '--harness' || arg === '--harnesses') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(
          `Invalid ${arg}: expected one or more comma-separated harness IDs (${SUPPORTED_HARNESS_IDS.join(', ')})`
        );
      }
      i += 1;
      for (const id of parseHarnessList(next, arg)) {
        if (!seenHarnesses.has(id)) {
          seenHarnesses.add(id);
          selectedHarnesses.push(id);
        }
      }
    } else if (arg.startsWith('--harness=') || arg.startsWith('--harnesses=')) {
      const eqIdx = arg.indexOf('=');
      const flagName = arg.slice(0, eqIdx);
      const rawVal = arg.slice(eqIdx + 1);
      for (const id of parseHarnessList(rawVal, flagName)) {
        if (!seenHarnesses.has(id)) {
          seenHarnesses.add(id);
          selectedHarnesses.push(id);
        }
      }
    } else if (arg === '--sloptimize') opts.sloptimizeMode = 'enabled';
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
  if (selectedHarnesses.length > 0) {
    opts.harnesses = selectedHarnesses;
  }
  return opts;
}

function readAndValidatePersonaManifest(rootDir = ROOT) {
  const manifestPath = path.join(rootDir, 'crew-persona.json');
  let rawText;
  try {
    rawText = readRegularFileBounded(manifestPath, MAX_DESCRIPTOR_BYTES, 'crew-persona.json');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      throw new Error(`Missing crew-persona.json at ${manifestPath}: ${err.message}`);
    }
    throw new Error(`Invalid crew-persona.json: ${err && err.message ? err.message : String(err)}`);
  }
  if (rawText.length === 0) {
    throw new Error(`Invalid crew-persona.json size (0B): must be 1..${MAX_DESCRIPTOR_BYTES} bytes`);
  }
  if (hasForbiddenDescriptorContent(rawText)) {
    throw new Error('Invalid crew-persona.json: forbidden secret, URL, or local path detected');
  }

  let manifest;
  try {
    manifest = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid JSON in crew-persona.json: ${err.message}`);
  }

  if (!isPlainObject(manifest)) {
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
        isPlainObject(ae) &&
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
  if (manifest.installerTargets !== undefined) {
    const it = manifest.installerTargets;
    if (
      !isPlainObject(it) ||
      it.schemaVersion !== 1 ||
      !['--harness', '--harnesses', '--target', '--targets'].includes(it.flag) ||
      !['csv', 'repeat'].includes(it.format) ||
      !Array.isArray(it.harnesses) ||
      it.harnesses.length === 0 ||
      !it.harnesses.every((h) => typeof h === 'string' && SUPPORTED_HARNESS_SET.has(h))
    ) {
      throw new Error(
        'Invalid crew-persona.json: installerTargets must declare schemaVersion 1, valid flag/format, and supported harnesses'
      );
    }
  }
  if (manifest.tooling !== undefined) {
    validatePersonaTooling(manifest.tooling, rootDir);
  }

  return manifest;
}

function validatePersonaToolingPath(relPath, fieldName, rootDir, expectedKind = 'file') {
  if (typeof relPath !== 'string' || !relPath.trim() || relPath !== relPath.trim()) {
    throw new Error(`Invalid crew-persona.json: tooling.${fieldName} must be a non-empty relative path string`);
  }
  if (
    CONTROL_CHAR_RE.test(relPath) ||
    relPath.includes('\\') ||
    relPath.includes('://') ||
    relPath.startsWith('/') ||
    relPath.startsWith('~') ||
    /^[A-Za-z]:/.test(relPath) ||
    path.isAbsolute(relPath)
  ) {
    throw new Error(
      `Invalid crew-persona.json: tooling.${fieldName} must be a repo-relative path without absolute prefixes or URLs`
    );
  }
  const segments = relPath.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new Error(
      `Invalid crew-persona.json: tooling.${fieldName} must not contain "..", ".", or empty path segments`
    );
  }
  const absRoot = path.resolve(rootDir);
  const candidate = path.resolve(absRoot, relPath);
  const lexicalRel = path.relative(absRoot, candidate);
  if (!lexicalRel || lexicalRel.startsWith('..') || path.isAbsolute(lexicalRel)) {
    throw new Error(`Invalid crew-persona.json: tooling.${fieldName} escapes repository root`);
  }
  assertNoAncestorSymlinks(candidate, `crew-persona.json tooling.${fieldName}`, absRoot);
  const st = assertNotSymlinkIfExists(candidate, `crew-persona.json tooling.${fieldName}`);
  if (!st) {
    throw new Error(
      `Invalid crew-persona.json: tooling.${fieldName} references missing repo path "${relPath}"`
    );
  }
  if (expectedKind === 'file' && !st.isFile()) {
    throw new Error(
      `Invalid crew-persona.json: tooling.${fieldName} must reference an existing file ("${relPath}")`
    );
  }
  if (expectedKind === 'dir' && !st.isDirectory()) {
    throw new Error(
      `Invalid crew-persona.json: tooling.${fieldName} must reference an existing directory ("${relPath}")`
    );
  }
  const realRoot = fs.realpathSync(absRoot);
  const realTarget = fs.realpathSync(candidate);
  const realRel = path.relative(realRoot, realTarget);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Invalid crew-persona.json: tooling.${fieldName} resolves outside repository root`);
  }
}

function validatePersonaTooling(tooling, rootDir) {
  if (!isPlainObject(tooling) || tooling.schemaVersion !== 1) {
    throw new Error('Invalid crew-persona.json: tooling must be a plain object with schemaVersion 1');
  }
  validatePersonaToolingPath(tooling.engine, 'engine', rootDir, 'file');
  validatePersonaToolingPath(tooling.trackAuditor, 'trackAuditor', rootDir, 'file');
  validatePersonaToolingPath(tooling.toolInstaller, 'toolInstaller', rootDir, 'file');
  validatePersonaToolingPath(tooling.connectorsDir, 'connectorsDir', rootDir, 'dir');

  for (const arrayField of ['datasets', 'foundryBuiltins']) {
    const arr = tooling[arrayField];
    if (
      !Array.isArray(arr) ||
      !arr.every(
        (entry) =>
          typeof entry === 'string' &&
          entry.length > 0 &&
          entry === entry.trim() &&
          !entry.includes('..') &&
          !entry.includes('/') &&
          !entry.includes('\\') &&
          TOOLING_ID_RE.test(entry)
      )
    ) {
      throw new Error(
        `Invalid crew-persona.json: tooling.${arrayField} must be an array of safe non-empty string identifiers`
      );
    }
  }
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

  assertNoAncestorSymlinks(descriptorPath, 'persona descriptor');
  assertNoAncestorSymlinks(presencePath, 'presence log');

  const descriptor = { ...manifest };
  delete descriptor.installerTargets;
  delete descriptor.tooling;
  const serializedDescriptor = JSON.stringify(descriptor, null, 2) + '\n';
  if (Buffer.byteLength(serializedDescriptor, 'utf8') > MAX_DESCRIPTOR_BYTES) {
    throw new Error(`Persona descriptor exceeds ${MAX_DESCRIPTOR_BYTES} bytes`);
  }
  writeAtomicNoFollow(descriptorPath, serializedDescriptor, 'persona descriptor', 0o600);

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
  appendNoFollow(presencePath, presenceLine, 'presence log', 0o600);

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
 * Validates a target path before embedding inside a Windows `.cmd` shim.
 * Rejects `"`, `\r`, `\n`, `\0`, `%`, `!`, and trailing `\`.
 */
function validateShimTargetPath(targetPath, label = 'shim target path') {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error(`Invalid ${label}: expected non-empty path`);
  }
  if (SHIM_TARGET_UNSAFE_RE.test(targetPath) || /\\$/.test(targetPath)) {
    throw new Error(
      `Unsafe ${label} rejected (quotes, %, !, control chars, or trailing backslash forbidden): ${JSON.stringify(targetPath.slice(0, 120))}`
    );
  }
  return targetPath;
}

/**
 * Formats a safe Windows `.cmd` shim invoking Node on a validated target path.
 * Fails closed on any unsafe character (`"`, `\r`, `\n`, `\0`, `%`, `!`, or trailing `\`).
 */
function formatWindowsCmdShim(targetPath, extraArgs = []) {
  const safeTarget = validateShimTargetPath(targetPath, 'Windows .cmd shim target');
  if (!Array.isArray(extraArgs)) {
    throw new Error('Invalid Windows .cmd shim args: expected array');
  }
  const safeArgs = extraArgs.map((arg, idx) =>
    validateShimTargetPath(arg, `Windows .cmd shim arg[${idx}]`)
  );
  const argSuffix = safeArgs.length > 0 ? ' ' + safeArgs.map((a) => `"${a}"`).join(' ') : '';
  return `@ECHO off\r\nnode "${safeTarget}"${argSuffix} %*\r\n`;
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
  if (/[\s.\\]$/.test(cmdPath) || SHIM_TARGET_UNSAFE_RE.test(cmdPath)) {
    return null;
  }
  try {
    const content = readRegularFileBounded(cmdPath, MAX_SHIM_BYTES, '.cmd shim');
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
 * Rejects `.ps1`, `\r`/`\n`/`\0` everywhere, rejects shell metacharacters and trailing
 * dots/spaces/backslashes on `.cmd`/`.bat` shims, resolves verified npm `.cmd` shims to
 * `process.execPath`, and fails closed on unresolvable `.cmd`/`.bat` shims.
 */
function buildSafeSpawnSpec(binPath, args) {
  if (typeof binPath !== 'string' || !binPath || !Array.isArray(args)) {
    return { ok: false, error: 'invalid command arguments' };
  }
  if (CONTROL_CHAR_RE.test(binPath)) {
    return { ok: false, error: 'control characters rejected in executable path' };
  }
  if (PS1_EXT_RE.test(binPath)) {
    return { ok: false, error: 'PowerShell .ps1 scripts are rejected (RT-GATE-10)' };
  }
  if (SHIM_TARGET_UNSAFE_RE.test(binPath) || /\\$/.test(binPath)) {
    return { ok: false, error: 'unsafe characters or trailing backslash rejected in executable path (RT-GATE-10)' };
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg)) {
      return { ok: false, error: 'control characters rejected in command argument' };
    }
  }

  if (CMD_BATCH_EXT_RE.test(binPath)) {
    if (/[\s.\\]$/.test(binPath)) {
      return { ok: false, error: 'trailing dot/space/backslash rejected on .cmd/.bat path (RT-GATE-10)' };
    }
    if (containsShellMetacharacters(binPath)) {
      return { ok: false, error: 'shell metacharacters rejected in .cmd/.bat path (RT-GATE-10)' };
    }
    for (const arg of args) {
      if (containsShellMetacharacters(arg) || /\\$/.test(arg)) {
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

function findBinaryOnPath(binaryName, env = process.env, opts = {}) {
  if (!binaryName || typeof binaryName !== 'string') return null;
  const platform = (opts && opts.platform) || process.platform;
  const isWin = platform === 'win32';
  const home = getHomeDir(env);
  const pathSep = isWin ? ';' : ':';
  const rawDirs = ((env && (env.PATH || env.Path)) || '').split(pathSep).filter(Boolean);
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
  let exts;
  if (isWin) {
    const filtered =
      env && env.PATHEXT
        ? env.PATHEXT.split(';')
            .map((e) => e.trim().toLowerCase())
            .filter((e) => SAFE_WIN_PATHEXT.has(e))
        : [];
    exts = filtered.length > 0 ? [...new Set(filtered)] : ['.exe', '.cmd', '.bat'];
  } else {
    exts = [''];
  }

  for (const dir of searchDirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, isWin ? `${binaryName}${ext}` : binaryName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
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
  assertNoAncestorSymlinks(destDir, 'destination dir');
  assertNoSymlinksInTree(destDir, 'destination dir');
  fs.mkdirSync(destDir, { recursive: true });
  for (const item of SYNC_ITEMS) {
    const srcPath = path.join(srcDir, item);
    if (!fs.existsSync(srcPath)) continue;
    const destPath = path.join(destDir, item);
    safeCopyTree(srcPath, destPath, `sync item ${item}`);
  }
}

function listMeasureUpSkillSlugs(rootDir = ROOT) {
  const srcSkills = path.join(rootDir, 'skills');
  if (!fs.existsSync(srcSkills)) return [];
  return fs
    .readdirSync(srcSkills, { withFileTypes: true })
    .filter((ent) => ent.isDirectory() && fs.existsSync(path.join(srcSkills, ent.name, 'SKILL.md')))
    .map((ent) => ent.name)
    .sort();
}

/**
 * Manage standalone MeasureUp skill dirs under `<harnessRoot>/skills/<slug>`:
 *   - Default (`mirrorSkills === false`): symlink-safe prune stale standalone MeasureUp skill dirs
 *     (leaving sibling/non-MeasureUp skills untouched).
 *   - Opt-in (`mirrorSkills === true`): symlink-safe mirror `skills/<slug>` into `destSkillsDir`.
 */
function syncOrPruneStandaloneSkills(srcRootDir, destSkillsDir, opts = {}) {
  const mirrorSkills = Boolean(opts.mirrorSkills);
  const dryRun = Boolean(opts.dryRun);
  const label = opts.label || 'standalone skills dir';
  const srcSkillsDir = path.join(srcRootDir, 'skills');
  const slugs = listMeasureUpSkillSlugs(srcRootDir);
  const mirrored = [];
  const pruned = [];

  if (slugs.length === 0) {
    return { mirrored, pruned };
  }

  if (mirrorSkills) {
    if (!dryRun) {
      assertNoAncestorSymlinks(destSkillsDir, label);
      assertNotSymlinkIfExists(destSkillsDir, label);
      fs.mkdirSync(destSkillsDir, { recursive: true });
    }
    for (const slug of slugs) {
      const target = path.join(destSkillsDir, slug);
      if (!dryRun) {
        safeCopyTree(path.join(srcSkillsDir, slug), target, `${label} (${slug})`);
      }
      mirrored.push(target);
    }
    return { mirrored, pruned };
  }

  const destSt = assertNotSymlinkIfExists(destSkillsDir, label);
  if (destSt && destSt.isDirectory()) {
    assertNoAncestorSymlinks(destSkillsDir, label);
    for (const slug of slugs) {
      const target = path.join(destSkillsDir, slug);
      const st = assertNotSymlinkIfExists(target, `${label} (${slug})`);
      if (st) {
        assertNoSymlinksInTree(target, `${label} (${slug})`);
        pruned.push(target);
        if (!dryRun) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    }
  }

  return { mirrored, pruned };
}

function getLatestCommitSha(env = process.env, rootDir = ROOT) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin || !fs.existsSync(path.join(rootDir, '.git'))) return '';
  const res = runCliSafe(gitBin, hardenedGitArgs(['rev-parse', 'HEAD']), env, 5000, rootDir);
  return res.ok && /^[0-9a-fA-F]{7,64}$/.test(res.stdout) ? res.stdout.slice(0, 40) : '';
}

function maybePullLatest(env = process.env, rootDir = ROOT) {
  const gitBin = findBinaryOnPath('git', env);
  if (!gitBin || !fs.existsSync(path.join(rootDir, '.git'))) {
    return { pulled: false, reason: 'no-git' };
  }
  const st = runCliSafe(gitBin, hardenedGitArgs(['status', '--porcelain']), env, 4000, rootDir);
  if (!st.ok || st.stdout !== '') {
    return { pulled: false, reason: 'dirty-working-tree' };
  }
  const branchRes = runCliSafe(
    gitBin,
    hardenedGitArgs(['rev-parse', '--abbrev-ref', 'HEAD']),
    env,
    4000,
    rootDir
  );
  if (!branchRes.ok || !branchRes.stdout) {
    return { pulled: false, reason: 'branch-check-failed' };
  }
  const branch = branchRes.stdout.trim();
  if (branch !== 'main') {
    return { pulled: false, reason: 'non-main-branch', branch };
  }
  const remoteRes = runCliSafe(
    gitBin,
    hardenedGitArgs(['remote', 'get-url', 'origin']),
    env,
    4000,
    rootDir
  );
  if (!remoteRes.ok || !remoteRes.stdout) {
    return { pulled: false, reason: 'no-origin-remote', branch };
  }
  const pull = runCliSafe(
    gitBin,
    hardenedGitArgs(['pull', '--ff-only', 'origin', 'main', '--tags']),
    env,
    15000,
    rootDir
  );
  return { pulled: pull.ok, reason: pull.ok ? 'pulled' : 'pull-failed', branch };
}

// ---------------------------------------------------------------------------
// Strict TOML Scanners & Mergers (Grok `[plugins].enabled` & Codex `config.toml`)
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

const BARE_TOML_KEY_RE = /^[A-Za-z0-9_-]+/;

/**
 * Advances past a complete TOML statement starting at `pos`, accurately skipping
 * triple-quoted multiline strings (`"""..."""`, `'''...'''`), single-line strings,
 * `#` comments, multiline arrays `[...]`, and inline tables `{...}`.
 * Fails closed by throwing on any unclosed string, array, or inline table before EOF.
 */
function skipTomlStatement(text, startPos, context = 'TOML') {
  let pos = startPos;
  const len = text.length;
  let bracketDepth = 0;
  let braceDepth = 0;

  while (pos < len) {
    if (text.startsWith('"""', pos)) {
      pos += 3;
      let closed = false;
      while (pos < len) {
        if (text[pos] === '\\' && pos + 1 < len) {
          pos += 2;
          continue;
        }
        if (text.startsWith('"""', pos)) {
          let q = 0;
          while (pos + q < len && text[pos + q] === '"') q += 1;
          pos += q;
          closed = true;
          break;
        }
        pos += 1;
      }
      if (!closed) {
        throw new Error(`Invalid ${context}: unclosed multiline basic string (""")`);
      }
      continue;
    }
    if (text.startsWith("'''", pos)) {
      pos += 3;
      let closed = false;
      while (pos < len) {
        if (text.startsWith("'''", pos)) {
          let q = 0;
          while (pos + q < len && text[pos + q] === "'") q += 1;
          pos += q;
          closed = true;
          break;
        }
        pos += 1;
      }
      if (!closed) {
        throw new Error(`Invalid ${context}: unclosed multiline literal string (''')`);
      }
      continue;
    }
    const ch = text[pos];
    if (ch === '"') {
      pos += 1;
      let closed = false;
      while (pos < len && text[pos] !== '\n') {
        if (text[pos] === '\\' && pos + 1 < len && text[pos + 1] !== '\n') {
          pos += 2;
          continue;
        }
        if (text[pos] === '"') {
          pos += 1;
          closed = true;
          break;
        }
        pos += 1;
      }
      if (!closed) {
        throw new Error(`Invalid ${context}: unclosed basic string (")`);
      }
      continue;
    }
    if (ch === "'") {
      pos += 1;
      let closed = false;
      while (pos < len && text[pos] !== '\n') {
        if (text[pos] === "'") {
          pos += 1;
          closed = true;
          break;
        }
        pos += 1;
      }
      if (!closed) {
        throw new Error(`Invalid ${context}: unclosed literal string (')`);
      }
      continue;
    }
    if (ch === '#') {
      while (pos < len && text[pos] !== '\n') pos += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      pos += 1;
      continue;
    }
    if (ch === ']') {
      if (bracketDepth > 0) bracketDepth -= 1;
      pos += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      pos += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      pos += 1;
      continue;
    }
    if (ch === '\n') {
      pos += 1;
      if (bracketDepth === 0 && braceDepth === 0) return pos;
      continue;
    }
    pos += 1;
  }

  if (bracketDepth > 0) {
    throw new Error(`Invalid ${context}: unclosed array bracket ([) before EOF`);
  }
  if (braceDepth > 0) {
    throw new Error(`Invalid ${context}: unclosed inline table brace ({) before EOF`);
  }
  return pos;
}

function parseTomlDottedKey(raw) {
  if (typeof raw !== 'string') return null;
  const len = raw.length;
  let pos = 0;
  const segments = [];

  while (true) {
    while (pos < len && (raw[pos] === ' ' || raw[pos] === '\t')) pos += 1;
    if (pos >= len) return null;

    const ch = raw[pos];
    if (ch === '"' || ch === "'") {
      try {
        const tok = parseTomlStringToken(raw, pos, 'TOML key');
        segments.push(tok.value);
        pos = tok.nextPos;
      } catch {
        return null;
      }
    } else {
      const match = BARE_TOML_KEY_RE.exec(raw.slice(pos));
      if (!match) return null;
      segments.push(match[0]);
      pos += match[0].length;
    }

    while (pos < len && (raw[pos] === ' ' || raw[pos] === '\t')) pos += 1;
    if (pos >= len) {
      return segments;
    }
    if (raw[pos] === '.') {
      pos += 1;
      continue;
    }
    return null;
  }
}

function parseTomlTableHeader(headerLine) {
  if (typeof headerLine !== 'string') return null;
  const trimmed = headerLine.trim();
  if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) {
    const segments = parseTomlDottedKey(trimmed.slice(2, -2));
    if (!segments || segments.length === 0) return null;
    return { isArray: true, segments };
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const segments = parseTomlDottedKey(trimmed.slice(1, -1));
    if (!segments || segments.length === 0) return null;
    return { isArray: false, segments };
  }
  return null;
}

function isTableHeaderEqual(header, expectedSegments) {
  if (!header || header.isArray || !Array.isArray(header.segments)) return false;
  if (header.segments.length !== expectedSegments.length) return false;
  for (let i = 0; i < expectedSegments.length; i += 1) {
    if (header.segments[i] !== expectedSegments[i]) return false;
  }
  return true;
}

function parseTomlKeyOnLine(text, startPos) {
  const len = text.length;
  let pos = startPos;
  while (pos < len && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
  const keyStart = pos;
  let inQuote = null;
  while (pos < len && text[pos] !== '\n') {
    const ch = text[pos];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && pos + 1 < len) {
        pos += 2;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      pos += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      pos += 1;
      continue;
    }
    if (ch === '#') return null;
    if (ch === '=') {
      const rawKey = text.slice(keyStart, pos).trim();
      return { rawKey, afterEqPos: pos + 1 };
    }
    pos += 1;
  }
  return null;
}

function parseTomlStringToken(text, startPos, context) {
  const len = text.length;
  let pos = startPos;
  const quote = text[pos];
  if (quote === '"') {
    if (text.startsWith('"""', pos)) {
      throw new Error(`Invalid ${context}: multiline strings are not allowed inside plugin ID array`);
    }
    pos += 1;
    let out = '';
    while (pos < len) {
      const ch = text[pos];
      if (ch === '\n' || ch === '\r') {
        throw new Error(`Invalid ${context}: unclosed basic string`);
      }
      if (ch === '\\') {
        if (pos + 1 >= len) {
          throw new Error(`Invalid ${context}: trailing escape in basic string`);
        }
        const esc = text[pos + 1];
        if (esc === '"' || esc === '\\') {
          out += esc;
          pos += 2;
        } else if (esc === 'b') {
          out += '\b';
          pos += 2;
        } else if (esc === 'f') {
          out += '\f';
          pos += 2;
        } else if (esc === 'n') {
          out += '\n';
          pos += 2;
        } else if (esc === 'r') {
          out += '\r';
          pos += 2;
        } else if (esc === 't') {
          out += '\t';
          pos += 2;
        } else if (esc === 'u' && /^[0-9A-Fa-f]{4}$/.test(text.slice(pos + 2, pos + 6))) {
          out += String.fromCharCode(parseInt(text.slice(pos + 2, pos + 6), 16));
          pos += 6;
        } else if (esc === 'U' && /^[0-9A-Fa-f]{8}$/.test(text.slice(pos + 2, pos + 10))) {
          out += String.fromCodePoint(parseInt(text.slice(pos + 2, pos + 10), 16));
          pos += 10;
        } else {
          throw new Error(`Invalid ${context}: unsupported escape sequence \\${esc}`);
        }
        continue;
      }
      if (ch === '"') {
        return { value: out, nextPos: pos + 1 };
      }
      out += ch;
      pos += 1;
    }
    throw new Error(`Invalid ${context}: unclosed basic string`);
  }
  if (quote === "'") {
    if (text.startsWith("'''", pos)) {
      throw new Error(`Invalid ${context}: multiline strings are not allowed inside plugin ID array`);
    }
    pos += 1;
    let out = '';
    while (pos < len) {
      const ch = text[pos];
      if (ch === '\n' || ch === '\r') {
        throw new Error(`Invalid ${context}: unclosed literal string`);
      }
      if (ch === "'") {
        return { value: out, nextPos: pos + 1 };
      }
      out += ch;
      pos += 1;
    }
    throw new Error(`Invalid ${context}: unclosed literal string`);
  }
  throw new Error(`Invalid ${context}: expected quoted string element`);
}

function parseGrokEnabledArray(text, openBracketPos) {
  const len = text.length;
  let pos = openBracketPos + 1;
  const items = [];
  let expectValueOrEnd = true;
  let closed = false;

  while (pos < len) {
    while (pos < len && (text[pos] === ' ' || text[pos] === '\t' || text[pos] === '\n')) {
      pos += 1;
    }
    if (pos >= len) break;
    if (text[pos] === '#') {
      while (pos < len && text[pos] !== '\n') pos += 1;
      continue;
    }
    if (text[pos] === ']') {
      pos += 1;
      closed = true;
      break;
    }
    if (!expectValueOrEnd) {
      if (text[pos] === ',') {
        pos += 1;
        expectValueOrEnd = true;
        continue;
      }
      throw new Error(
        'Invalid [plugins].enabled array in Grok config.toml: expected comma or closing "]"'
      );
    }
    if (text[pos] === '[') {
      throw new Error(
        'Unclosed [plugins].enabled array in Grok config.toml before "[" or next section header'
      );
    }
    if (text[pos] !== '"' && text[pos] !== "'") {
      throw new Error(
        'Invalid [plugins].enabled array in Grok config.toml: expected quoted plugin ID string'
      );
    }
    const tok = parseTomlStringToken(text, pos, '[plugins].enabled');
    const candidate = tok.value;
    if (!SAFE_PLUGIN_ID_RE.test(candidate)) {
      throw new Error(
        `Invalid plugin ID in [plugins].enabled: ${JSON.stringify(candidate.slice(0, 64))}`
      );
    }
    items.push(candidate);
    pos = tok.nextPos;
    expectValueOrEnd = false;
  }

  if (!closed) {
    throw new Error('Unclosed [plugins].enabled array in Grok config.toml');
  }

  // Validate trailing characters on the closing `]` line: only whitespace and optional `# comment`
  while (pos < len && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
  if (pos < len && text[pos] !== '\n' && text[pos] !== '#') {
    throw new Error('Unexpected trailing content after [plugins].enabled array in Grok config.toml');
  }
  while (pos < len && text[pos] !== '\n') pos += 1;
  if (pos < len && text[pos] === '\n') pos += 1;

  return { items, endPos: pos };
}

function mergeGrokEnabledPluginsToml(tomlContent, pluginId = PLUGIN_ID) {
  const safePluginId = assertSafePluginId(pluginId, 'pluginId');
  const text = String(tomlContent || '').replace(/\r\n/g, '\n');
  const len = text.length;
  const pluginsSectionSegments = ['plugins'];

  let pos = 0;
  let currentSection = null;
  let foundPluginsSection = false;
  let pluginsInsertPos = -1;
  const enabledBlocks = [];

  while (pos < len) {
    const lineStart = pos;
    while (pos < len && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
    if (pos >= len) break;
    if (text[pos] === '\n') {
      pos += 1;
      continue;
    }
    if (text[pos] === '#') {
      while (pos < len && text[pos] !== '\n') pos += 1;
      if (pos < len && text[pos] === '\n') pos += 1;
      continue;
    }
    if (text[pos] === '[') {
      let lineEnd = text.indexOf('\n', pos);
      if (lineEnd === -1) lineEnd = len;
      const headerLine = stripTomlCommentOutsideQuotes(text.slice(pos, lineEnd)).trim();
      const parsedHeader = parseTomlTableHeader(headerLine);
      if (!parsedHeader) {
        throw new Error(
          `Invalid TOML table header in Grok config.toml: ${JSON.stringify(headerLine.slice(0, 80))}`
        );
      }
      if (isTableHeaderEqual(currentSection, pluginsSectionSegments) && pluginsInsertPos === -1) {
        pluginsInsertPos = lineStart;
      }
      currentSection = parsedHeader;
      if (isTableHeaderEqual(currentSection, pluginsSectionSegments)) {
        foundPluginsSection = true;
        pluginsInsertPos = -1;
      }
      pos = lineEnd < len ? lineEnd + 1 : len;
      continue;
    }

    const keyMatch = parseTomlKeyOnLine(text, pos);
    const keySegs = keyMatch ? parseTomlDottedKey(keyMatch.rawKey) : null;
    const isPluginsEnabledKey =
      isTableHeaderEqual(currentSection, pluginsSectionSegments) &&
      keySegs !== null &&
      keySegs.length === 1 &&
      keySegs[0] === 'enabled';

    if (isPluginsEnabledKey) {
      let valPos = keyMatch.afterEqPos;
      while (valPos < len && (text[valPos] === ' ' || text[valPos] === '\t')) valPos += 1;
      if (valPos >= len || text[valPos] !== '[') {
        throw new Error(
          'Invalid [plugins].enabled in Grok config.toml: expected a TOML array of plugin ID strings'
        );
      }
      const parsed = parseGrokEnabledArray(text, valPos);
      enabledBlocks.push({ start: lineStart, end: parsed.endPos, items: parsed.items });
      pos = parsed.endPos;
      continue;
    }

    pos = skipTomlStatement(text, pos, 'Grok config.toml');
  }

  if (!foundPluginsSection) {
    const prefix = text.trimEnd();
    return (prefix ? `${prefix}\n\n` : '') + `[plugins]\nenabled = ["${safePluginId}"]\n`;
  }

  const collected = new Set();
  for (const blk of enabledBlocks) {
    for (const item of blk.items) {
      collected.add(item);
    }
  }
  collected.add(safePluginId);
  const formattedLine = `enabled = [${[...collected].map((p) => `"${p}"`).join(', ')}]\n`;

  if (enabledBlocks.length > 0) {
    let out = '';
    let cursor = 0;
    for (let i = 0; i < enabledBlocks.length; i += 1) {
      const blk = enabledBlocks[i];
      out += text.slice(cursor, blk.start);
      if (i === 0) {
        out += formattedLine;
      }
      cursor = blk.end;
    }
    out += text.slice(cursor);
    return out.trimEnd() + '\n';
  }

  if (pluginsInsertPos !== -1) {
    const before = text.slice(0, pluginsInsertPos);
    const after = text.slice(pluginsInsertPos);
    const trimmedBefore = before.replace(/(?<!\n)\n+$/, '');
    const trailingNewlines = before.slice(trimmedBefore.length) || '\n';
    return `${trimmedBefore}\n${formattedLine.trimEnd()}${trailingNewlines}${after}`.trimEnd() + '\n';
  }

  return `${text.trimEnd()}\n${formattedLine}`;
}

/**
 * TOML-aware merger for Codex `config.toml`:
 *   - Ignores `#` comments and multiline triple-quoted strings when detecting sections.
 *   - Adds `[marketplaces.<pluginId>]` and `[plugins."<pluginId>@<pluginId>"]` if absent.
 *   - Flips `enabled = false` -> `enabled = true` anywhere inside `[plugins."<pluginId>@<pluginId>"]`
 *     (even after intervening keys or comments), or inserts `enabled = true` if missing.
 */
function mergeCodexConfigToml(tomlContent, pluginId = PLUGIN_ID, repoGitUrl = REPO_GIT_URL) {
  const safePluginId = assertSafePluginId(pluginId, 'pluginId');
  const text = String(tomlContent || '').replace(/\r\n/g, '\n');
  const len = text.length;
  const mpHeader = `[marketplaces.${safePluginId}]`;
  const pluginHeader = `[plugins."${safePluginId}@${safePluginId}"]`;
  const mpSegments = ['marketplaces', safePluginId];
  const pluginSegments = ['plugins', `${safePluginId}@${safePluginId}`];

  let pos = 0;
  let currentSection = null;
  let hasMarketplace = false;
  let hasPluginSection = false;
  let pluginSectionEnd = -1;
  let pluginEnabledMatch = null;

  while (pos < len) {
    const lineStart = pos;
    while (pos < len && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
    if (pos >= len) break;
    if (text[pos] === '\n') {
      pos += 1;
      continue;
    }
    if (text[pos] === '#') {
      while (pos < len && text[pos] !== '\n') pos += 1;
      if (pos < len && text[pos] === '\n') pos += 1;
      continue;
    }
    if (text[pos] === '[') {
      let lineEnd = text.indexOf('\n', pos);
      if (lineEnd === -1) lineEnd = len;
      const headerLine = stripTomlCommentOutsideQuotes(text.slice(pos, lineEnd)).trim();
      const parsedHeader = parseTomlTableHeader(headerLine);
      if (!parsedHeader) {
        throw new Error(
          `Invalid TOML table header in Codex config.toml: ${JSON.stringify(headerLine.slice(0, 80))}`
        );
      }
      if (isTableHeaderEqual(currentSection, pluginSegments) && pluginSectionEnd === -1) {
        pluginSectionEnd = lineStart;
      }
      currentSection = parsedHeader;
      if (isTableHeaderEqual(currentSection, mpSegments)) hasMarketplace = true;
      if (isTableHeaderEqual(currentSection, pluginSegments)) {
        hasPluginSection = true;
        pluginSectionEnd = -1;
      }
      pos = lineEnd < len ? lineEnd + 1 : len;
      continue;
    }

    const stmtEnd = skipTomlStatement(text, pos, 'Codex config.toml');
    if (isTableHeaderEqual(currentSection, pluginSegments)) {
      const keyMatch = parseTomlKeyOnLine(text, pos);
      const keySegs = keyMatch ? parseTomlDottedKey(keyMatch.rawKey) : null;
      if (keySegs && keySegs.length === 1 && keySegs[0] === 'enabled') {
        const valSlice = stripTomlCommentOutsideQuotes(text.slice(keyMatch.afterEqPos, stmtEnd)).trim();
        pluginEnabledMatch = {
          valStart: keyMatch.afterEqPos,
          stmtEnd,
          value: valSlice.toLowerCase(),
        };
      }
    }
    pos = stmtEnd;
  }

  let next = text;
  let changed = false;

  if (hasPluginSection) {
    if (pluginEnabledMatch) {
      if (pluginEnabledMatch.value === 'false') {
        const rawRest = next.slice(pluginEnabledMatch.valStart, pluginEnabledMatch.stmtEnd);
        const replaced = rawRest.replace(/false/i, 'true');
        next =
          next.slice(0, pluginEnabledMatch.valStart) +
          replaced +
          next.slice(pluginEnabledMatch.stmtEnd);
        changed = true;
      }
    } else {
      if (pluginSectionEnd !== -1) {
        const before = next.slice(0, pluginSectionEnd);
        const after = next.slice(pluginSectionEnd);
        const trimmedBefore = before.replace(/(?<!\n)\n+$/, '');
        const trailingNewlines = before.slice(trimmedBefore.length) || '\n';
        next = `${trimmedBefore}\nenabled = true${trailingNewlines}${after}`;
      } else {
        next = `${next.trimEnd()}\nenabled = true\n`;
      }
      changed = true;
    }
  }

  if (!hasMarketplace) {
    next =
      (next.trimEnd() ? `${next.trimEnd()}\n\n` : '') +
      `${mpHeader}\nsource_type = "git"\nsource = "${repoGitUrl}"\n`;
    changed = true;
  }

  if (!hasPluginSection) {
    next =
      (next.trimEnd() ? `${next.trimEnd()}\n\n` : '') +
      `${pluginHeader}\nenabled = true\n`;
    changed = true;
  }

  return { content: changed ? next.trimEnd() + '\n' : text, changed };
}

// ---------------------------------------------------------------------------
// Claude Code 2.1.356+ Multi-Profile Discovery & Zero-Bloat CLAUDE.md Hygiene
// ---------------------------------------------------------------------------

function lstatExists(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isClaudeProfileDirectory(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    for (const marker of ['settings.json', '.claude.json', 'plugins', 'projects']) {
      if (lstatExists(path.join(dirPath, marker))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Discover Claude Code configuration roots:
 *   - When `CLAUDE_CONFIG_DIR` is explicitly set (non-empty), returns ONLY that resolved root
 *     (if it exists or `binPath` is present), leaving sibling `~/.claude-*` profiles untouched.
 *   - When `CLAUDE_CONFIG_DIR` is unset, returns `~/.claude` (when present or `binPath` is found)
 *     followed by all valid non-symlink sibling `~/.claude-*` profile directories in sorted order.
 */
function discoverClaudeConfigRoots(home, env, binPath) {
  const explicit =
    env && typeof env.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
      ? env.CLAUDE_CONFIG_DIR.trim()
      : '';
  if (explicit) {
    const root = path.resolve(explicit);
    return lstatExists(root) || binPath ? [root] : [];
  }

  const roots = [];
  const defaultRoot = path.join(home, '.claude');
  if (lstatExists(defaultRoot) || binPath) {
    roots.push(defaultRoot);
  }

  try {
    const homeSt = fs.lstatSync(home);
    if (!homeSt.isSymbolicLink() && homeSt.isDirectory()) {
      const entries = fs.readdirSync(home).sort();
      for (const name of entries) {
        if (!/^\.claude-[A-Za-z0-9._-]+$/.test(name)) continue;
        const candidate = path.join(home, name);
        if (isClaudeProfileDirectory(candidate)) {
          roots.push(candidate);
        }
      }
    }
  } catch {
    // Ignore unreadable home directory
  }

  return roots;
}

function hasClaudeDefaultImport(text, defaultClaudeRoot = null) {
  const src = String(text || '');
  const resolvedDefaultMd =
    typeof defaultClaudeRoot === 'string' && defaultClaudeRoot.trim()
      ? path.join(path.resolve(defaultClaudeRoot.trim()), 'CLAUDE.md')
      : '';
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('@')) continue;
    const ref = line.slice(1).trim();
    if (
      ref === '~/.claude/CLAUDE.md' ||
      ref === '$HOME/.claude/CLAUDE.md' ||
      (resolvedDefaultMd && ref === resolvedDefaultMd)
    ) {
      return true;
    }
  }
  return false;
}

function stripMarkedBlockLinear(text, startMarker, endMarker) {
  const src = String(text || '');
  let out = '';
  let pos = 0;
  let strippedCount = 0;
  while (pos < src.length) {
    const startIdx = src.indexOf(startMarker, pos);
    if (startIdx === -1) {
      out += src.slice(pos);
      break;
    }
    const endIdx = src.indexOf(endMarker, startIdx + startMarker.length);
    if (endIdx === -1) {
      out += src.slice(pos);
      break;
    }
    strippedCount += 1;
    const sliceEnd = startIdx > pos && src[startIdx - 1] === '\n' ? startIdx - 1 : startIdx;
    out += src.slice(pos, sliceEnd);
    out += '\n';
    let nextPos = endIdx + endMarker.length;
    if (nextPos < src.length && src[nextPos] === '\r') nextPos += 1;
    if (nextPos < src.length && src[nextPos] === '\n') nextPos += 1;
    pos = nextPos;
  }
  return { text: out, strippedCount };
}

/**
 * Zero-bloat `CLAUDE.md` hygiene for secondary Claude Code 2.1.356+ profiles
 * (`claudeRoot !== ~/.claude`):
 *   - Primary profile (`~/.claude`): untouched (MeasureUp adds 0 bytes to primary CLAUDE.md).
 *   - Secondary profile: when `~/.claude/CLAUDE.md` exists and is non-empty, ensures
 *     `@~/.claude/CLAUDE.md` is linked (opt-out via `CREW_CLAUDE_NO_IMPORT=1`) and strips any
 *     duplicate managed Crew blocks already supplied by `~/.claude/CLAUDE.md` so zero duplicate
 *     tokens burn per turn. Fail-closed on symlinks (`lstatSync`) and atomic (`writeAtomicNoFollow`).
 */
function syncSecondaryClaudeMdHygiene(claudeRoot, home, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const env = safeOpts.env || process.env;
  const dryRun = Boolean(safeOpts.dryRun);
  const resolvedRoot = path.resolve(claudeRoot);
  const resolvedDefaultRoot = path.resolve(
    safeOpts.defaultClaudeRoot || path.join(home || getHomeDir(env), '.claude')
  );

  const claudeMdPath = path.join(resolvedRoot, 'CLAUDE.md');
  assertNoAncestorSymlinks(claudeMdPath, 'claude CLAUDE.md');
  const existingSt = assertNotSymlinkIfExists(claudeMdPath, 'claude CLAUDE.md');
  if (existingSt && !existingSt.isFile()) {
    throw new Error(`Invalid claude CLAUDE.md: must be a regular file (${claudeMdPath})`);
  }

  if (resolvedRoot === resolvedDefaultRoot) {
    return {
      changed: false,
      isSecondary: false,
      inheritedDefaultClaudeMd: false,
      deduplicatedBlocks: 0,
    };
  }

  const noDefaultImport =
    safeOpts.noDefaultImport === true ||
    String((env && env.CREW_CLAUDE_NO_IMPORT) || '').trim() === '1';

  let defaultMdText = '';
  try {
    const defaultMdPath = path.join(resolvedDefaultRoot, 'CLAUDE.md');
    assertNoAncestorSymlinks(defaultMdPath, 'default claude CLAUDE.md');
    const defSt = assertNotSymlinkIfExists(defaultMdPath, 'default claude CLAUDE.md');
    if (defSt && defSt.isFile() && defSt.size > 0 && defSt.size <= MAX_CLAUDE_MD_BYTES) {
      defaultMdText = readRegularFileBounded(
        defaultMdPath,
        MAX_CLAUDE_MD_BYTES,
        'default claude CLAUDE.md'
      );
    }
  } catch {
    defaultMdText = '';
  }

  if (!defaultMdText.trim()) {
    return {
      changed: false,
      isSecondary: true,
      inheritedDefaultClaudeMd: false,
      deduplicatedBlocks: 0,
    };
  }

  const existing = existingSt
    ? readRegularFileBounded(claudeMdPath, MAX_CLAUDE_MD_BYTES, 'claude CLAUDE.md')
    : '';
  let body = existing.replace(/\r\n/g, '\n');
  let inheritedDefaultClaudeMd = hasClaudeDefaultImport(body, resolvedDefaultRoot);

  if (!inheritedDefaultClaudeMd && !noDefaultImport) {
    const trimmed = body.trim();
    body = trimmed
      ? `${CLAUDE_DEFAULT_IMPORT_LINE}\n\n${trimmed}`
      : CLAUDE_DEFAULT_IMPORT_LINE;
    inheritedDefaultClaudeMd = true;
  }

  if (!inheritedDefaultClaudeMd) {
    return {
      changed: false,
      isSecondary: true,
      inheritedDefaultClaudeMd: false,
      deduplicatedBlocks: 0,
    };
  }

  let deduplicatedBlocks = 0;
  for (const [startMarker, endMarker] of [
    [CLAUDE_BRIDGE_START, CLAUDE_BRIDGE_END],
    [LEGACY_GRAPH_NAV_START, LEGACY_GRAPH_NAV_END],
  ]) {
    if (
      defaultMdText.includes(startMarker) &&
      defaultMdText.includes(endMarker) &&
      body.includes(startMarker) &&
      body.includes(endMarker)
    ) {
      const stripped = stripMarkedBlockLinear(body, startMarker, endMarker);
      body = stripped.text;
      deduplicatedBlocks += stripped.strippedCount;
    }
  }

  const normalized = body.replace(/\n{3,}/g, '\n\n').trim();
  const next = normalized ? `${normalized}\n` : '';

  if (next === existing) {
    return {
      changed: false,
      isSecondary: true,
      inheritedDefaultClaudeMd,
      deduplicatedBlocks,
    };
  }

  if (!dryRun) {
    writeAtomicNoFollow(claudeMdPath, next, 'claude CLAUDE.md', 0o600);
  }
  return {
    changed: true,
    isSecondary: true,
    inheritedDefaultClaudeMd,
    deduplicatedBlocks,
  };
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
  let rawHarnesses;

  if (homeOrOptions && typeof homeOrOptions === 'object') {
    env = homeOrOptions.env || process.env;
    home = homeOrOptions.home || getHomeDir(env);
    version = assertSafeVersion(homeOrOptions.version || readCurrentVersion(), '0.2.5');
    dryRun = Boolean(homeOrOptions.dryRun);
    pluginId = assertSafePluginId(homeOrOptions.pluginId || PLUGIN_ID, 'pluginId');
    rawHarnesses = homeOrOptions.harnesses ?? (homeOrOptions.harness ? [homeOrOptions.harness] : null);
  } else {
    env = (extraOpts && extraOpts.env) || process.env;
    home = homeOrOptions || getHomeDir(env);
    version = assertSafeVersion(versionArg || readCurrentVersion(), '0.2.5');
    dryRun = Boolean(extraOpts && extraOpts.dryRun);
    pluginId = assertSafePluginId((extraOpts && extraOpts.pluginId) || PLUGIN_ID, 'pluginId');
    rawHarnesses =
      (extraOpts && (extraOpts.harnesses ?? (extraOpts.harness ? [extraOpts.harness] : null))) ||
      null;
  }

  const selectedSet = rawHarnesses ? new Set(normalizeSelectedHarnesses(rawHarnesses)) : null;
  const shouldPrune = (id) => !selectedSet || selectedSet.has(id);

  const summary = {
    version,
    pluginId,
    dryRun,
    claudePruned: [],
    codexPruned: [],
    grokPruned: [],
    grokRegistryKeysPruned: [],
  };

  // 1. Claude Code superseded cache versions (across active CLAUDE_CONFIG_DIR or all discovered ~/.claude* profiles)
  if (shouldPrune('claude')) {
    const claudeRoots = discoverClaudeConfigRoots(home, env, null);
    for (const claudeRoot of claudeRoots) {
      const claudeCacheParent = path.join(claudeRoot, 'plugins', 'cache', pluginId, pluginId);
      const claudeCurrentDir = path.join(claudeCacheParent, version);
      assertNoAncestorSymlinks(claudeCacheParent, 'claude cache dir');
      const claudeParentSt = assertNotSymlinkIfExists(claudeCacheParent, 'claude cache dir');
      const claudeCurrentSt =
        claudeParentSt && claudeParentSt.isDirectory()
          ? assertNotSymlinkIfExists(claudeCurrentDir, 'claude current cache dir')
          : null;
      if (claudeParentSt && claudeParentSt.isDirectory() && claudeCurrentSt && claudeCurrentSt.isDirectory()) {
        for (const entry of fs.readdirSync(claudeCacheParent)) {
          if (entry === version) continue;
          const target = path.join(claudeCacheParent, entry);
          assertNotSymlinkIfExists(target, 'claude cache version');
          assertNoSymlinksInTree(target, 'claude cache version');
          summary.claudePruned.push(target);
          if (!dryRun) {
            fs.rmSync(target, { recursive: true, force: true });
          }
        }
      }
    }
  }

  // 2. OpenAI Codex superseded cache versions + stale plugin-install-* temp dirs
  if (shouldPrune('codex')) {
    const codexRoot = (env && env.CODEX_HOME) || path.join(home, '.codex');
    const codexPersonaRoot = path.join(codexRoot, 'plugins', 'cache', pluginId);
    const codexCacheParent = path.join(codexPersonaRoot, pluginId);
    const codexCurrentDir = path.join(codexCacheParent, version);
    assertNoAncestorSymlinks(codexPersonaRoot, 'codex cache root');
    const codexPersonaSt = assertNotSymlinkIfExists(codexPersonaRoot, 'codex cache root');
    if (codexPersonaSt && codexPersonaSt.isDirectory()) {
      assertNoAncestorSymlinks(codexCacheParent, 'codex cache dir');
      const codexParentSt = assertNotSymlinkIfExists(codexCacheParent, 'codex cache dir');
      const codexCurrentSt =
        codexParentSt && codexParentSt.isDirectory()
          ? assertNotSymlinkIfExists(codexCurrentDir, 'codex current cache dir')
          : null;
      if (codexParentSt && codexParentSt.isDirectory() && codexCurrentSt && codexCurrentSt.isDirectory()) {
        for (const entry of fs.readdirSync(codexCacheParent)) {
          if (entry === version) continue;
          const target = path.join(codexCacheParent, entry);
          assertNotSymlinkIfExists(target, 'codex cache version');
          assertNoSymlinksInTree(target, 'codex cache version');
          summary.codexPruned.push(target);
          if (!dryRun) {
            fs.rmSync(target, { recursive: true, force: true });
          }
        }
      }
      for (const sibling of fs.readdirSync(codexPersonaRoot)) {
        if (!sibling.startsWith('plugin-install-')) continue;
        const target = path.join(codexPersonaRoot, sibling);
        assertNotSymlinkIfExists(target, 'codex temp install dir');
        assertNoSymlinksInTree(target, 'codex temp install dir');
        summary.codexPruned.push(target);
        if (!dryRun) {
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    }
  }

  // 3. Grok CLI stale duplicate `<pluginId>-*` directories & obsolete `registry.json` keys
  if (shouldPrune('grok')) {
    const grokRoot = path.join(home, '.grok');
    const grokInstalledDir = path.join(grokRoot, 'installed-plugins');
    assertNoAncestorSymlinks(grokInstalledDir, 'grok installed-plugins dir');
    const grokInstalledSt = assertNotSymlinkIfExists(grokInstalledDir, 'grok installed-plugins dir');
    if (grokInstalledSt && grokInstalledSt.isDirectory()) {
      const matchingDirs = [];
      for (const name of fs.readdirSync(grokInstalledDir)) {
        if (name !== `${pluginId}-local` && !name.startsWith(`${pluginId}-`)) continue;
        const full = path.join(grokInstalledDir, name);
        const st = assertNotSymlinkIfExists(full, 'grok installed plugin dir');
        if (!st || !st.isDirectory()) continue;
        matchingDirs.push({
          name,
          full,
          isLocalFallback: name === `${pluginId}-local`,
          mtimeMs: st.mtimeMs || 0,
        });
      }
      matchingDirs.sort((a, b) => {
        if (a.isLocalFallback !== b.isLocalFallback) return a.isLocalFallback ? 1 : -1;
        if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
        return a.name.localeCompare(b.name);
      });

      const canonical = matchingDirs[0];
      const canonicalName = (canonical && canonical.name) || `${pluginId}-local`;

      for (const stale of matchingDirs.slice(1)) {
        assertNotSymlinkIfExists(stale.full, 'grok stale plugin dir');
        assertNoSymlinksInTree(stale.full, 'grok stale plugin dir');
        summary.grokPruned.push(stale.full);
        if (!dryRun) {
          fs.rmSync(stale.full, { recursive: true, force: true });
        }
      }

      const regFile = path.join(grokInstalledDir, 'registry.json');
      const regSt = assertNotSymlinkIfExists(regFile, 'Grok registry.json');
      if (regSt && regSt.isFile()) {
        const reg = readJsonObjectBounded(regFile, MAX_REGISTRY_BYTES, 'Grok registry.json');
        if (isPlainObject(reg.repos)) {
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
            writeAtomicNoFollow(
              regFile,
              JSON.stringify(reg, null, 2) + '\n',
              'Grok registry.json',
              0o600
            );
          }
        }
      }
    }
  }

  return summary;
}

// ---------------------------------------------------------------------------
// Per-Harness Sync Routines (9 Harnesses, Zero Sibling Clobbering)
// ---------------------------------------------------------------------------

function syncSingleClaudeConfigRoot(claudeRoot, binPath, home, version, commitSha, opts) {
  const pluginsRoot = path.join(claudeRoot, 'plugins');
  const mpDir = path.join(pluginsRoot, 'marketplaces', PLUGIN_ID);
  const cacheParent = path.join(pluginsRoot, 'cache', PLUGIN_ID, PLUGIN_ID);
  const targetCacheDir = path.join(cacheParent, version);
  const knownMpFile = path.join(pluginsRoot, 'known_marketplaces.json');
  const installedFile = path.join(pluginsRoot, 'installed_plugins.json');
  const settingsFile = path.join(claudeRoot, 'settings.json');
  const key = `${PLUGIN_ID}@${PLUGIN_ID}`;
  const noHooks = Boolean(
    opts.noHooks || String((opts.env && opts.env.CREW_MANAGED_INSTALL) || '').trim() === '1'
  );

  // Step 1: Validate root/plugins symlink safety and ALL existing JSON configs BEFORE mutating disk
  assertNoAncestorSymlinks(claudeRoot, 'claude root');
  const rootSt = assertNotSymlinkIfExists(claudeRoot, 'claude root');
  if (rootSt && !rootSt.isDirectory()) {
    throw new Error(`Invalid claude root: must be a directory (${claudeRoot})`);
  }
  assertNoAncestorSymlinks(pluginsRoot, 'claude plugins root');
  const pluginsSt = assertNotSymlinkIfExists(pluginsRoot, 'claude plugins root');
  if (pluginsSt && !pluginsSt.isDirectory()) {
    throw new Error(`Invalid claude plugins root: must be a directory (${pluginsRoot})`);
  }

  assertNoAncestorSymlinks(knownMpFile, 'known_marketplaces.json');
  const knownSt = assertNotSymlinkIfExists(knownMpFile, 'known_marketplaces.json');
  const known = knownSt
    ? readJsonObjectBounded(knownMpFile, MAX_REGISTRY_BYTES, 'known_marketplaces.json')
    : {};

  assertNoAncestorSymlinks(installedFile, 'installed_plugins.json');
  const installedSt = assertNotSymlinkIfExists(installedFile, 'installed_plugins.json');
  const data = installedSt
    ? readJsonObjectBounded(installedFile, MAX_REGISTRY_BYTES, 'installed_plugins.json')
    : { version: 2, plugins: {} };
  if (data.plugins !== undefined && !isPlainObject(data.plugins)) {
    throw new Error('Invalid installed_plugins.json: expected "plugins" to be a JSON object');
  }

  assertNoAncestorSymlinks(settingsFile, 'claude settings.json');
  const settingsSt = assertNotSymlinkIfExists(settingsFile, 'claude settings.json');
  const s = settingsSt
    ? readJsonObjectBounded(settingsFile, MAX_REGISTRY_BYTES, 'claude settings.json')
    : {};
  if (s.enabledPlugins !== undefined && !isPlainObject(s.enabledPlugins)) {
    throw new Error('Invalid claude settings.json: expected "enabledPlugins" to be a JSON object');
  }
  if (s.extraKnownMarketplaces !== undefined && !isPlainObject(s.extraKnownMarketplaces)) {
    throw new Error('Invalid claude settings.json: expected "extraKnownMarketplaces" to be a JSON object');
  }

  // Validate CLAUDE.md symlink/file safety before mutating disk
  const claudeMdFile = path.join(claudeRoot, 'CLAUDE.md');
  assertNoAncestorSymlinks(claudeMdFile, 'claude CLAUDE.md');
  const claudeMdSt = assertNotSymlinkIfExists(claudeMdFile, 'claude CLAUDE.md');
  if (claudeMdSt && !claudeMdSt.isFile()) {
    throw new Error(`Invalid claude CLAUDE.md: must be a regular file (${claudeMdFile})`);
  }

  const actions = [];
  const profileEnv = { ...(opts.env || {}), CLAUDE_CONFIG_DIR: claudeRoot };
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], profileEnv);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', PLUGIN_ID], profileEnv);
    const up = runCliSafe(binPath, ['plugin', 'update', key], profileEnv);
    const cliOk = up.ok || runCliSafe(binPath, ['plugin', 'install', key], profileEnv).ok;
    actions.push(cliOk ? 'CLI synced' : 'CLI fallback to local sync');
  }

  // Step 2: Sync local plugin cache & marketplace bundles
  fs.mkdirSync(pluginsRoot, { recursive: true });
  const nowIso = new Date().toISOString();
  copyTreeFiltered(ROOT, mpDir);
  copyTreeFiltered(ROOT, targetCacheDir);

  // Step 3: Atomically write manifests and settings.json
  known[PLUGIN_ID] = {
    source: { source: 'github', repo: REPO_SLUG },
    installLocation: mpDir,
    lastUpdated: nowIso,
  };
  writeAtomicNoFollow(
    knownMpFile,
    JSON.stringify(known, null, 2) + '\n',
    'known_marketplaces.json',
    0o600
  );

  data.plugins = data.plugins || {};
  const prev = Array.isArray(data.plugins[key]) && isPlainObject(data.plugins[key][0]) ? data.plugins[key][0] : null;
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
  writeAtomicNoFollow(
    installedFile,
    JSON.stringify(data, null, 2) + '\n',
    'installed_plugins.json',
    0o600
  );

  s.enabledPlugins = s.enabledPlugins || {};
  s.enabledPlugins[key] = !noHooks;
  s.extraKnownMarketplaces = s.extraKnownMarketplaces || {};
  s.extraKnownMarketplaces[PLUGIN_ID] = {
    source: { source: 'github', repo: REPO_SLUG },
  };
  writeAtomicNoFollow(
    settingsFile,
    JSON.stringify(s, null, 2) + '\n',
    'claude settings.json',
    0o600
  );

  // Step 4: Zero-bloat secondary-profile CLAUDE.md hygiene (Claude Code 2.1.356+)
  const mdSync = syncSecondaryClaudeMdHygiene(claudeRoot, home, {
    defaultClaudeRoot: path.join(home, '.claude'),
    env: opts.env,
    dryRun: false,
  });

  // Step 5: Prune/mirror standalone skills and prune superseded cache versions for this profile
  const skillSync = syncOrPruneStandaloneSkills(ROOT, path.join(claudeRoot, 'skills'), {
    mirrorSkills: Boolean(opts.mirrorSkills),
    dryRun: false,
    label: 'claude standalone skills dir',
  });

  const pruned = pruneSupersededCacheVersions(home, version, {
    env: profileEnv,
    dryRun: false,
    harnesses: ['claude'],
  });

  actions.push(`cache synced -> v${version}`);
  if (noHooks) {
    actions.push('no-hooks (managed standby)');
  }
  if (pruned.claudePruned.length > 0) {
    actions.push(`pruned ${pruned.claudePruned.length} stale version(s)`);
  }
  if (skillSync.mirrored.length > 0) {
    actions.push(`mirrored ${skillSync.mirrored.length} skill(s)`);
  } else if (skillSync.pruned.length > 0) {
    actions.push(`pruned ${skillSync.pruned.length} standalone skill(s)`);
  }
  if (mdSync.deduplicatedBlocks > 0) {
    actions.push(`deduped ${mdSync.deduplicatedBlocks} CLAUDE.md block(s)`);
  }

  return { claudeRoot, actions, mdSync };
}

function syncClaudeCode(binPath, home, version, commitSha, opts) {
  const roots = discoverClaudeConfigRoots(home, opts.env, binPath);
  if (roots.length === 0) {
    return { id: 'claude', harness: HARNESS_DISPLAY_LABELS.claude, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    const profileSuffix =
      roots.length > 1
        ? ` across ${roots.length} profiles (${roots.map((r) => path.basename(r)).join(', ')})`
        : '';
    return {
      id: 'claude',
      harness: HARNESS_DISPLAY_LABELS.claude,
      detected: true,
      binary: binPath || roots[0],
      profiles: roots,
      action: `would sync v${version}${profileSuffix}, merge settings.json, and prune superseded cache versions`,
    };
  }

  let primaryActions = [];
  for (let i = 0; i < roots.length; i += 1) {
    const synced = syncSingleClaudeConfigRoot(roots[i], binPath, home, version, commitSha, opts);
    if (i === 0) primaryActions = synced.actions;
  }

  const actions = [...primaryActions];
  if (roots.length > 1) {
    actions.push(`synced ${roots.length} profiles (${roots.map((r) => path.basename(r)).join(', ')})`);
  }

  return {
    id: 'claude',
    harness: HARNESS_DISPLAY_LABELS.claude,
    detected: true,
    binary: binPath || roots[0],
    profiles: roots,
    action: actions.join(' · ') || `updated to v${version}`,
  };
}

function syncCodex(binPath, home, version, opts) {
  migrateCodexConfig({ home, env: opts.env, binary: binPath, dryRun: opts.dryRun });
  const codexRoot = (opts.env && opts.env.CODEX_HOME) || path.join(home, '.codex');
  const hasDir = fs.existsSync(codexRoot);
  if (!binPath && !hasDir) {
    return { id: 'codex', harness: HARNESS_DISPLAY_LABELS.codex, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'codex',
      harness: HARNESS_DISPLAY_LABELS.codex,
      detected: true,
      binary: binPath || codexRoot,
      action: `would sync v${version}, merge config.toml, and prune superseded cache/temp dirs`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    const addRes = runCliSafe(binPath, ['plugin', 'add', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
    actions.push(addRes.ok ? 'CLI synced' : 'CLI fallback to local sync');
  }

  assertNoAncestorSymlinks(codexRoot, 'codex root');
  const cacheParent = path.join(codexRoot, 'plugins', 'cache', PLUGIN_ID, PLUGIN_ID);
  const targetCacheDir = path.join(cacheParent, version);
  copyTreeFiltered(ROOT, targetCacheDir);
  actions.push(`cache synced -> v${version}`);

  const configToml = path.join(codexRoot, 'config.toml');
  assertNoAncestorSymlinks(configToml, 'codex config.toml');
  const cfgSt = assertNotSymlinkIfExists(configToml, 'codex config.toml');
  const rawToml = cfgSt
    ? readRegularFileBounded(configToml, MAX_REGISTRY_BYTES, 'codex config.toml')
    : '';
  const merged = mergeCodexConfigToml(rawToml, PLUGIN_ID, REPO_GIT_URL);
  if (merged.changed) {
    writeAtomicNoFollow(configToml, merged.content, 'codex config.toml', 0o600);
    actions.push('merged config.toml');
  }

  const skillSync = syncOrPruneStandaloneSkills(ROOT, path.join(codexRoot, 'skills'), {
    mirrorSkills: Boolean(opts.mirrorSkills),
    dryRun: false,
    label: 'codex standalone skills dir',
  });
  if (skillSync.mirrored.length > 0) {
    actions.push(`mirrored ${skillSync.mirrored.length} skill(s)`);
  } else if (skillSync.pruned.length > 0) {
    actions.push(`pruned ${skillSync.pruned.length} standalone skill(s)`);
  }

  const pruned = pruneSupersededCacheVersions(home, version, { env: opts.env, dryRun: false, harnesses: ['codex'] });
  if (pruned.codexPruned.length > 0) {
    actions.push(`pruned ${pruned.codexPruned.length} stale dir(s)`);
  }

  return {
    id: 'codex',
    harness: HARNESS_DISPLAY_LABELS.codex,
    detected: true,
    binary: binPath || codexRoot,
    action: actions.join(' · ') || `updated to v${version}`,
  };
}

function syncGrok(binPath, home, version, commitSha, opts) {
  const grokRoot = path.join(home, '.grok');
  const hasDir = fs.existsSync(grokRoot);
  if (!binPath && !hasDir) {
    return { id: 'grok', harness: HARNESS_DISPLAY_LABELS.grok, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'grok',
      harness: HARNESS_DISPLAY_LABELS.grok,
      detected: true,
      binary: binPath || grokRoot,
      action: `would sync v${version}, merge config.toml, and prune duplicate ${PLUGIN_ID}-* entries`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    const cliRes = runCliSafe(binPath, ['plugin', 'install', REPO_SLUG, '--trust'], opts.env);
    actions.push(cliRes.ok ? 'CLI synced' : 'CLI fallback to local sync');
  }

  const nowIso = new Date().toISOString();
  const installedDir = path.join(grokRoot, 'installed-plugins');
  assertNoAncestorSymlinks(installedDir, 'grok installed-plugins dir');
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
  assertNoAncestorSymlinks(regFile, 'Grok registry.json');
  const regSt = assertNotSymlinkIfExists(regFile, 'Grok registry.json');
  const reg = regSt
    ? readJsonObjectBounded(regFile, MAX_REGISTRY_BYTES, 'Grok registry.json')
    : { version: 1, repos: {} };
  if (reg.repos !== undefined && !isPlainObject(reg.repos)) {
    throw new Error('Invalid Grok registry.json: expected "repos" to be a JSON object');
  }
  reg.repos = reg.repos || {};
  const existing = isPlainObject(reg.repos[targetFolder]) ? reg.repos[targetFolder] : null;
  reg.repos[targetFolder] = {
    kind: {
      type: 'Git',
      url: REPO_URL,
      commit: commitSha || (existing && isPlainObject(existing.kind) && existing.kind.commit) || 'HEAD',
    },
    installed_at: (existing && existing.installed_at) || nowIso,
    updated_at: nowIso,
    path: targetPath,
    plugins: { [PLUGIN_ID]: {} },
  };
  writeAtomicNoFollow(
    regFile,
    JSON.stringify(reg, null, 2) + '\n',
    'Grok registry.json',
    0o600
  );
  actions.push(`synced ${targetFolder} -> v${version}`);

  const pruned = pruneSupersededCacheVersions(home, version, { env: opts.env, dryRun: false, harnesses: ['grok'] });
  if (pruned.grokPruned.length > 0 || pruned.grokRegistryKeysPruned.length > 0) {
    actions.push(
      `pruned ${pruned.grokPruned.length} duplicate dir(s), ${pruned.grokRegistryKeysPruned.length} key(s)`
    );
  }

  const cfgFile = path.join(grokRoot, 'config.toml');
  assertNoAncestorSymlinks(cfgFile, 'Grok config.toml');
  const cfgSt = assertNotSymlinkIfExists(cfgFile, 'Grok config.toml');
  const raw = cfgSt
    ? readRegularFileBounded(cfgFile, MAX_REGISTRY_BYTES, 'Grok config.toml')
    : '';
  const normalized = mergeGrokEnabledPluginsToml(raw, PLUGIN_ID);
  if (normalized !== raw) {
    writeAtomicNoFollow(cfgFile, normalized, 'Grok config.toml', 0o600);
    actions.push('merged config.toml');
  }

  const skillSync = syncOrPruneStandaloneSkills(ROOT, path.join(grokRoot, 'skills'), {
    mirrorSkills: Boolean(opts.mirrorSkills),
    dryRun: false,
    label: 'grok standalone skills dir',
  });
  if (skillSync.mirrored.length > 0) {
    actions.push(`mirrored ${skillSync.mirrored.length} skill(s)`);
  } else if (skillSync.pruned.length > 0) {
    actions.push(`pruned ${skillSync.pruned.length} standalone skill(s)`);
  }

  return {
    id: 'grok',
    harness: HARNESS_DISPLAY_LABELS.grok,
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
    return { id: 'antigravity', harness: HARNESS_DISPLAY_LABELS.antigravity, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'antigravity',
      harness: HARNESS_DISPLAY_LABELS.antigravity,
      detected: true,
      binary: binPath || agyPluginDir,
      antigravityMode,
      action: `would sync ~/.gemini/config/plugins/${PLUGIN_ID} -> v${version} (mode=${antigravityMode})`,
    };
  }

  const actions = [];
  if (binPath && !opts.noPull) {
    const cliRes = runCliSafe(binPath, ['plugin', 'install', REPO_URL], opts.env);
    actions.push(cliRes.ok ? 'CLI synced' : 'CLI fallback to local sync');
  }

  copyTreeFiltered(ROOT, agyPluginDir);
  actions.push(`synced ~/.gemini/config/plugins/${PLUGIN_ID} -> v${version}`);

  applyAntigravityPluginMode(agyPluginDir, antigravityMode);
  syncAntigravityGlobalRule(home, antigravityMode);
  actions.push(`mode=${antigravityMode}`);

  const skillSync = syncOrPruneStandaloneSkills(ROOT, path.join(home, '.gemini', 'skills'), {
    mirrorSkills: Boolean(opts.mirrorSkills),
    dryRun: false,
    label: 'antigravity standalone skills dir',
  });
  if (skillSync.mirrored.length > 0) {
    actions.push(`mirrored ${skillSync.mirrored.length} skill(s)`);
  } else if (skillSync.pruned.length > 0) {
    actions.push(`pruned ${skillSync.pruned.length} standalone skill(s)`);
  }

  return {
    id: 'antigravity',
    harness: HARNESS_DISPLAY_LABELS.antigravity,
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
    return { id: 'gemini', harness: HARNESS_DISPLAY_LABELS.gemini, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'gemini',
      harness: HARNESS_DISPLAY_LABELS.gemini,
      detected: true,
      binary: binPath || extDir,
      action: `would sync ~/.gemini/extensions/${PLUGIN_ID} -> v${version}`,
    };
  }

  copyTreeFiltered(ROOT, extDir);
  return {
    id: 'gemini',
    harness: HARNESS_DISPLAY_LABELS.gemini,
    detected: true,
    binary: binPath || extDir,
    action: `synced ~/.gemini/extensions/${PLUGIN_ID} -> v${version}`,
  };
}

function syncCopilotCli(binPath, home, version, opts) {
  const copilotDir = path.join(home, '.copilot');
  const hasDir = fs.existsSync(copilotDir);
  if (!binPath && !hasDir) {
    return { id: 'copilot', harness: HARNESS_DISPLAY_LABELS.copilot, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'copilot',
      harness: HARNESS_DISPLAY_LABELS.copilot,
      detected: true,
      binary: binPath || copilotDir,
      action: `would run copilot marketplace add/update/install -> v${version}`,
    };
  }

  const actions = [];
  let cliSucceeded = false;
  if (binPath && !opts.noPull) {
    runCliSafe(binPath, ['plugin', 'marketplace', 'add', REPO_SLUG], opts.env);
    runCliSafe(binPath, ['plugin', 'marketplace', 'update', PLUGIN_ID], opts.env);
    const up = runCliSafe(binPath, ['plugin', 'update', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
    if (up.ok) {
      cliSucceeded = true;
    } else {
      const inst = runCliSafe(binPath, ['plugin', 'install', `${PLUGIN_ID}@${PLUGIN_ID}`], opts.env);
      cliSucceeded = inst.ok;
    }
    actions.push(cliSucceeded ? `CLI updated -> v${version}` : 'CLI failed; falling back to local plugin copy');
  }

  if (!cliSucceeded || hasDir) {
    assertNoAncestorSymlinks(copilotDir, 'copilot root');
    copyTreeFiltered(ROOT, path.join(copilotDir, 'plugins', PLUGIN_ID));
    actions.push(`synced ~/.copilot/plugins/${PLUGIN_ID} -> v${version}`);
  }

  return {
    id: 'copilot',
    harness: HARNESS_DISPLAY_LABELS.copilot,
    detected: true,
    binary: binPath || copilotDir,
    action: actions.join(' · ') || `updated to v${version}`,
  };
}

function syncPi(bins, home, version, opts) {
  const piBin = bins.pi || bins.omp;
  const piExtDir = path.join(home, '.pi', 'agent', 'extensions');
  const ompExtDir = path.join(home, '.omp', 'agent', 'extensions');
  const hasPiDir = fs.existsSync(piExtDir);
  const hasOmpDir = fs.existsSync(ompExtDir);
  const hasDir = hasPiDir || hasOmpDir;
  if (!piBin && !hasDir) {
    return { id: 'pi', harness: HARNESS_DISPLAY_LABELS.pi, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'pi',
      harness: HARNESS_DISPLAY_LABELS.pi,
      detected: true,
      binary: piBin || (hasPiDir ? piExtDir : ompExtDir),
      action: `would sync pi-extension -> v${version}`,
    };
  }

  const actions = [];
  let cliSucceeded = false;
  if (piBin && !opts.noPull) {
    const cliRes = runCliSafe(piBin, ['install', ROOT], opts.env);
    cliSucceeded = cliRes.ok;
    actions.push(cliRes.ok ? 'pi install synced' : 'pi CLI failed; falling back to local extension copy');
  }

  let copiedAny = false;
  if (fs.existsSync(piExtDir)) {
    copyTreeFiltered(ROOT, path.join(piExtDir, PLUGIN_ID));
    actions.push(`synced ~/.pi/agent/extensions/${PLUGIN_ID} -> v${version}`);
    copiedAny = true;
  }
  if (fs.existsSync(ompExtDir)) {
    copyTreeFiltered(ROOT, path.join(ompExtDir, PLUGIN_ID));
    actions.push(`synced ~/.omp/agent/extensions/${PLUGIN_ID} -> v${version}`);
    copiedAny = true;
  }

  // Fresh install when binary exists but no extension directory existed yet (e.g. --no-pull or CLI failure)
  if (!copiedAny && piBin && (!cliSucceeded || opts.noPull)) {
    const freshTargetRoot = !bins.pi && bins.omp ? ompExtDir : piExtDir;
    const displayRoot = !bins.pi && bins.omp ? '~/.omp/agent/extensions' : '~/.pi/agent/extensions';
    copyTreeFiltered(ROOT, path.join(freshTargetRoot, PLUGIN_ID));
    actions.push(`synced ${displayRoot}/${PLUGIN_ID} -> v${version}`);
  }

  return {
    id: 'pi',
    harness: HARNESS_DISPLAY_LABELS.pi,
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
    return { id: 'opencode', harness: HARNESS_DISPLAY_LABELS.opencode, detected: false, action: 'skipped (not installed)' };
  }
  if (opts.dryRun) {
    return {
      id: 'opencode',
      harness: HARNESS_DISPLAY_LABELS.opencode,
      detected: true,
      binary: ocBin || ocPluginsDir,
      action: `would sync ~/.config/opencode/plugins/${PLUGIN_ID}.mjs -> v${version}`,
    };
  }

  const bundleDir = path.join(ocRoot, PLUGIN_ID);
  copyTreeFiltered(ROOT, bundleDir);
  assertNoAncestorSymlinks(ocPluginsDir, 'opencode plugins dir');
  fs.mkdirSync(ocPluginsDir, { recursive: true });
  const shim = [
    '// MeasureUp (Delta Dana / Delta Dave) OpenCode / Kilo Code plugin entrypoint.',
    `export * from '../${PLUGIN_ID}/.opencode/plugins/${PLUGIN_ID}.mjs';`,
    `export { default } from '../${PLUGIN_ID}/.opencode/plugins/${PLUGIN_ID}.mjs';`,
    '',
  ].join('\n');
  writeAtomicNoFollow(
    path.join(ocPluginsDir, `${PLUGIN_ID}.mjs`),
    shim,
    'opencode plugin shim',
    0o644
  );

  return {
    id: 'opencode',
    harness: HARNESS_DISPLAY_LABELS.opencode,
    detected: true,
    binary: ocBin || ocPluginsDir,
    action: `synced ~/.config/opencode/plugins/${PLUGIN_ID}.mjs -> v${version}`,
  };
}

// ---------------------------------------------------------------------------
// Orchestrator & Report Formatter
// ---------------------------------------------------------------------------

function runHarnessIsolated(id, fn) {
  try {
    return fn();
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    return {
      id,
      harness: HARNESS_DISPLAY_LABELS[id] || id,
      detected: true,
      error: msg,
      action: `error: ${msg}`,
    };
  }
}

function syncAllHarnesses(options = {}) {
  const env = options.env || process.env;
  const dryRun = Boolean(options.dryRun);
  const noPull = options.noPull !== undefined ? Boolean(options.noPull) : dryRun;
  const pullEnabled = Boolean(options.pull === true && !dryRun && !noPull);
  const mirrorSkills = Boolean(options.mirrorSkills);
  const home = options.home || getHomeDir(env);
  const selectedHarnesses = normalizeSelectedHarnesses(options.harnesses);
  const selectedSet = selectedHarnesses ? new Set(selectedHarnesses) : null;
  const include = (id) => !selectedSet || selectedSet.has(id);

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
  const noHooks = Boolean(
    options.noHooks || String((effectiveEnv && effectiveEnv.CREW_MANAGED_INSTALL) || '').trim() === '1'
  );
  const antigravityMode = resolveAntigravityMode(options, effectiveEnv);

  const pullResult = pullEnabled
    ? maybePullLatest(effectiveEnv, options.rootDir || ROOT)
    : { pulled: false, reason: dryRun ? 'dry-run' : 'pull-disabled' };

  const version = readCurrentVersion(ROOT);
  const commitSha = getLatestCommitSha(effectiveEnv, ROOT);

  const bins = {
    claude: include('claude') ? findBinaryOnPath('claude', effectiveEnv) : null,
    codex: include('codex') ? findBinaryOnPath('codex', effectiveEnv) : null,
    copilot: include('copilot') ? findBinaryOnPath('copilot', effectiveEnv) : null,
    grok: include('grok') ? findBinaryOnPath('grok', effectiveEnv) : null,
    agy: include('antigravity') ? findBinaryOnPath('agy', effectiveEnv) : null,
    gemini: include('gemini') ? findBinaryOnPath('gemini', effectiveEnv) : null,
    pi: include('pi') ? findBinaryOnPath('pi', effectiveEnv) : null,
    omp: include('pi') ? findBinaryOnPath('omp', effectiveEnv) : null,
    opencode: include('opencode') ? findBinaryOnPath('opencode', effectiveEnv) : null,
    kilo: include('opencode') ? findBinaryOnPath('kilo', effectiveEnv) : null,
  };

  const opts = { env: effectiveEnv, dryRun, noPull, noHooks, antigravityMode, mirrorSkills };
  const results = [];
  if (include('claude')) {
    results.push(runHarnessIsolated('claude', () => syncClaudeCode(bins.claude, home, version, commitSha, opts)));
  }
  if (include('codex')) {
    results.push(runHarnessIsolated('codex', () => syncCodex(bins.codex, home, version, opts)));
  }
  if (include('grok')) {
    results.push(runHarnessIsolated('grok', () => syncGrok(bins.grok, home, version, commitSha, opts)));
  }
  if (include('antigravity')) {
    results.push(runHarnessIsolated('antigravity', () => syncAntigravity(bins.agy, home, version, opts)));
  }
  if (include('gemini')) {
    results.push(runHarnessIsolated('gemini', () => syncGeminiCli(bins.gemini, home, version, opts)));
  }
  if (include('copilot')) {
    results.push(runHarnessIsolated('copilot', () => syncCopilotCli(bins.copilot, home, version, opts)));
  }
  if (include('pi')) {
    results.push(runHarnessIsolated('pi', () => syncPi(bins, home, version, opts)));
  }
  if (include('opencode')) {
    results.push(runHarnessIsolated('opencode', () => syncOpenCode(bins, home, version, opts)));
  }
  if (include('cursor')) {
    results.push(
      runHarnessIsolated('cursor', () => {
        const cursorRes = syncCursorHarness({
          rootDir: ROOT,
          pluginId: 'measureup',
          version,
          env: effectiveEnv,
          home,
          dryRun,
          syncItems: SYNC_ITEMS,
          mirrorSkills,
          noHooks,
        });
        return {
          ...cursorRes,
          id: cursorRes.id || 'cursor',
          harness: cursorRes.harness || HARNESS_DISPLAY_LABELS.cursor,
        };
      })
    );
  }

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

  const errors = results
    .filter((r) => Boolean(r && r.error))
    .map((r) => ({ id: r.id, harness: r.harness, error: r.error }));

  return {
    pluginId: PLUGIN_ID,
    repoSlug: REPO_SLUG,
    version,
    platform: `${process.platform} (${os.arch()})`,
    dryRun,
    pull: pullEnabled,
    noPull,
    noHooks,
    pullResult,
    mirrorSkills,
    selectedHarnesses,
    antigravityMode,
    hasErrors: errors.length > 0,
    errors,
    results,
    registry,
    tooling,
  };
}

function formatSyncReport(report) {
  const lines = [
    `MeasureUp (Delta Dana / Delta Dave) Hermetic 9-Harness Installer (v${report.version} · ${report.platform}${report.dryRun ? ' · DRY RUN' : ''})`,
    '─'.repeat(92),
  ];
  for (const r of report.results || []) {
    const icon = r.error ? '✗' : r.detected ? '✓' : '○';
    const label = r.harness || (r.id && HARNESS_DISPLAY_LABELS[r.id]) || r.id || 'Unknown Harness';
    const name = String(label).padEnd(22, ' ');
    lines.push(`  ${icon} ${name} : ${r.action}`);
  }
  lines.push('─'.repeat(92));
  const detectedCount = (report.results || []).filter((r) => r.detected).length;
  lines.push(
    `  Harnesses synced : ${detectedCount} / ${(report.results || []).length} compatible AI coding harnesses detected`
  );
  if (Array.isArray(report.selectedHarnesses) && report.selectedHarnesses.length > 0) {
    lines.push(`  Targeted harness : ${report.selectedHarnesses.join(', ')}`);
  }
  if (report.antigravityMode) {
    lines.push(`  Antigravity mode : ${report.antigravityMode}`);
  }
  if (report.hasErrors && Array.isArray(report.errors) && report.errors.length > 0) {
    lines.push(
      `  Harness errors   : ✗ ${report.errors.length} harness(es) failed (${report.errors.map((e) => e.id).join(', ')})`
    );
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
      'MeasureUp (Delta Dana / Delta Dave) Cross-Platform Hermetic 9-Harness Installer',
      '',
      'Usage:',
      '  node scripts/install-all.js [options]',
      '',
      'Options:',
      '  --dry-run                         Preview detected harnesses and sync actions without writing files',
      '  --json                            Emit machine-readable JSON sync report',
      '  --pull                            Opt in to fast-forward pulling origin/main before syncing (off by default)',
      '  --no-pull                         Skip remote git/CLI pull commands and sync local checkout only',
      '  --no-hooks                        Managed standby install (skip eager per-persona hook wiring; also via CREW_MANAGED_INSTALL=1)',
      '  --mirror-skills                   Mirror MeasureUp skills into standalone ~/.<harness>/skills/ dirs',
      '                                    (default: prune duplicate standalone skills when plugin bundle provides them)',
      '  --harness <id[,id...]>            Target only selected harness(es) (alias: --harnesses; repeatable & CSV;',
      `                                    allowed: ${SUPPORTED_HARNESS_IDS.join(', ')})`,
      '  --sloptimize[=auto|enabled|disabled]',
      '                                    Configure SlopTimize (st) token-savings mode (default: CREW_SLOPTIMIZE_MODE or auto)',
      '  --no-sloptimize                   Disable SlopTimize (st) shell prefixing cleanly',
      '  --graph-nav[=auto|enabled|disabled]',
      '                                    Configure CrewGraph (crew-graph) graph-navigation mode (default: CREW_GRAPH_NAVIGATION_MODE or auto)',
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
    process.exit(1);
  }
  if (cliOpts.help) {
    printHelp();
    process.exit(0);
  }

  let report;
  try {
    report = syncAllHarnesses({
      dryRun: cliOpts.dryRun,
      pull: cliOpts.pull && !cliOpts.noPull && !cliOpts.dryRun,
      noPull: cliOpts.noPull,
      noHooks: cliOpts.noHooks,
      mirrorSkills: cliOpts.mirrorSkills,
      harnesses: cliOpts.harnesses,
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
  if (report.hasErrors) {
    process.exitCode = 1;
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
  MAX_CLAUDE_MD_BYTES,
  CLAUDE_DEFAULT_IMPORT_LINE,
  CLAUDE_BRIDGE_START,
  CLAUDE_BRIDGE_END,
  LEGACY_GRAPH_NAV_START,
  LEGACY_GRAPH_NAV_END,
  VALID_TOOLING_MODES,
  CANONICAL_HARNESS_IDS,
  SUPPORTED_HARNESS_IDS,
  HARNESS_DISPLAY_LABELS,
  normalizeToolingMode,
  parseHarnessList,
  normalizeSelectedHarnesses,
  resolveCrewConfigDir,
  resolveMeasureUpConfigPath,
  readCrewRegistryTooling,
  resolveToolingOptions,
  persistToolingConfig,
  parseCliArgs,
  readAndValidatePersonaManifest,
  registerPersonaPresence,
  findBinaryOnPath,
  validateShimTargetPath,
  formatWindowsCmdShim,
  resolveCmdShim,
  buildSafeSpawnSpec,
  scrubChildEnv,
  runCliSafe,
  copyTreeFiltered,
  syncOrPruneStandaloneSkills,
  maybePullLatest,
  mergeGrokEnabledPluginsToml,
  mergeCodexConfigToml,
  isClaudeProfileDirectory,
  discoverClaudeConfigRoots,
  hasClaudeDefaultImport,
  stripMarkedBlockLinear,
  syncSecondaryClaudeMdHygiene,
  pruneSupersededCacheVersions,
  syncAllHarnesses,
  formatSyncReport,
};
