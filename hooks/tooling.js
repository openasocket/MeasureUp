'use strict';
// Configurable tri-state tooling policy (auto | enabled | disabled) for
// SlopTimize (`st`) token savings and RustyGraphify codebase graph navigation.
// Bounded O_NOFOLLOW JSON/prompt validation via lib/fs-safe.js, zero external
// dependencies, zero hardcoded host paths, zero-byte standby when inactive.

const fs = require('node:fs');
const path = require('node:path');
const {
  isPlainObject,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  readJsonObjectBounded,
  getHomeDir,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');

const VALID_TOOLING_MODES = new Set(['auto', 'enabled', 'disabled']);
const SAFE_BIN_NAME_RE = /^[A-Za-z0-9._-]+$/;
const TOOLING_CONTROL_RE = /[\r\n\0]/;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_CREW_REGISTRY_BYTES = 1024 * 1024;
const MAX_PROMPT_BYTES = 128 * 1024;
const MAX_PATH_ENTRIES = 128;
const SAFE_WIN_PATHEXT = new Set(['.exe', '.cmd', '.bat']);

function resolveConfigBase(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const xdg = typeof safeEnv.XDG_CONFIG_HOME === 'string' ? safeEnv.XDG_CONFIG_HOME.trim() : '';
  return xdg ? path.resolve(xdg) : path.join(getHomeDir(safeEnv), '.config');
}

function resolveMeasureUpConfigPath(env = process.env) {
  return path.join(resolveConfigBase(env), 'measureup', 'config.json');
}

function normalizeToolingMode(raw, flagName = 'tooling mode', options = {}) {
  const rejectEmpty = Boolean(
    options && (options.rejectEmpty || options.requireValue || options.allowEmpty === false)
  );
  if (raw === undefined || raw === null) {
    if (rejectEmpty) {
      throw new Error(`Invalid ${flagName}: expected auto, enabled, or disabled`);
    }
    return 'auto';
  }
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) {
    if (rejectEmpty) {
      throw new Error(`Invalid ${flagName}: expected auto, enabled, or disabled`);
    }
    return 'auto';
  }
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

function tryNormalizeToolingMode(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  try {
    return normalizeToolingMode(raw, 'tooling mode', { rejectEmpty: true });
  } catch {
    return null;
  }
}

function validatePromptFilePath(candidatePath) {
  if (typeof candidatePath !== 'string') return null;
  const trimmed = candidatePath.trim();
  if (!trimmed || TOOLING_CONTROL_RE.test(trimmed) || !path.isAbsolute(trimmed)) return null;
  const resolved = path.resolve(trimmed);
  try {
    assertNoAncestorSymlinks(resolved, 'tooling prompt path');
    const st = assertNotSymlinkIfExists(resolved, 'tooling prompt path');
    if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_PROMPT_BYTES) return null;
    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fd = fs.openSync(resolved, openFlags);
    try {
      const fdSt = fs.fstatSync(fd);
      if (!fdSt.isFile() || fdSt.size <= 0 || fdSt.size > MAX_PROMPT_BYTES) return null;
    } finally {
      fs.closeSync(fd);
    }
    return resolved;
  } catch {
    return null;
  }
}

function findExecutableOnPath(binName, env = process.env, opts = {}) {
  if (typeof binName !== 'string' || !SAFE_BIN_NAME_RE.test(binName)) return null;
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const platform = (opts && opts.platform) || process.platform;
  const isWin = platform === 'win32';
  const pathVar = effectiveEnv.PATH || effectiveEnv.Path || '';
  if (!pathVar) return null;
  const delimiter = isWin ? ';' : ':';
  const dirs = [...new Set(String(pathVar).split(delimiter).filter(Boolean))].slice(0, MAX_PATH_ENTRIES);
  let exts;
  if (isWin) {
    const rawExts = String(effectiveEnv.PATHEXT || '.EXE;.CMD;.BAT')
      .split(';')
      .map((e) => e.trim().toLowerCase())
      .filter((e) => SAFE_WIN_PATHEXT.has(e));
    exts = rawExts.length > 0 ? [...new Set(rawExts)] : ['.exe', '.cmd', '.bat'];
  } else {
    exts = [''];
  }
  for (const dir of dirs) {
    if (TOOLING_CONTROL_RE.test(dir)) continue;
    for (const ext of exts) {
      const candidate =
        isWin && ext && !binName.toLowerCase().endsWith(ext)
          ? path.join(dir, `${binName}${ext}`)
          : path.join(dir, binName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          if ((st.mode & 0o111) === 0) continue;
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Keep scanning PATH
      }
    }
  }
  return null;
}

function isStDisabledEnv(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const raw = safeEnv.ST_DISABLED;
  if (raw === undefined || raw === null) return false;
  const val = String(raw).trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes' || val === 'on';
}

function readPersistedToolingConfig(env = process.env) {
  const empty = {
    sloptimize: null,
    graphNavigation: null,
    sloptimizePromptPath: null,
    graphNavigationPromptPath: null,
  };
  try {
    const cfgPath = resolveMeasureUpConfigPath(env);
    const parsed = readJsonObjectBounded(cfgPath, MAX_CONFIG_BYTES, 'measureup config.json');
    const raw = isPlainObject(parsed.tooling)
      ? parsed.tooling
      : isPlainObject(parsed.toolingIntegration)
        ? parsed.toolingIntegration
        : null;
    if (!raw) return empty;
    return {
      sloptimize: tryNormalizeToolingMode(raw.sloptimize),
      graphNavigation: tryNormalizeToolingMode(raw.graphNavigation),
      sloptimizePromptPath: validatePromptFilePath(raw.sloptimizePromptPath),
      graphNavigationPromptPath: validatePromptFilePath(raw.graphNavigationPromptPath),
    };
  } catch {
    return empty;
  }
}

function readCrewRegistryTooling(env = process.env) {
  const empty = {
    sloptimize: null,
    graphNavigation: null,
    sloptimizePromptPath: null,
    graphNavigationPromptPath: null,
  };
  try {
    const regPath = path.join(resolveCrewConfigDir(env), 'registry.json');
    const parsed = readJsonObjectBounded(regPath, MAX_CREW_REGISTRY_BYTES, 'crew registry.json');
    const execModel = isPlainObject(parsed.executiveModel) ? parsed.executiveModel : null;
    if (!execModel) return empty;
    const ti = isPlainObject(execModel.toolingIntegration) ? execModel.toolingIntegration : {};
    return {
      sloptimize: tryNormalizeToolingMode(ti.sloptimize),
      graphNavigation: tryNormalizeToolingMode(ti.graphNavigation),
      sloptimizePromptPath: validatePromptFilePath(ti.sloptimizePromptPath || execModel.sloptimizePromptPath),
      graphNavigationPromptPath: validatePromptFilePath(
        ti.graphNavigationPromptPath || execModel.graphNavigationPromptPath
      ),
    };
  } catch {
    return empty;
  }
}

function hasVerifiedLocalGraph(cwd) {
  if (!cwd || typeof cwd !== 'string') return false;
  try {
    const outDir = path.join(cwd, 'rustygraphify-out');
    const dirSt = assertNotSymlinkIfExists(outDir, 'rustygraphify-out');
    if (!dirSt || !dirSt.isDirectory()) return false;
    const graphSt = assertNotSymlinkIfExists(path.join(outDir, 'graph.json'), 'graph.json');
    return Boolean(graphSt && graphSt.isFile());
  } catch {
    return false;
  }
}

function hasLocalSloptimizeMarker(cwd) {
  if (!cwd || typeof cwd !== 'string') return false;
  try {
    const markerSt = assertNotSymlinkIfExists(path.join(cwd, '.sloptimize'), '.sloptimize');
    return Boolean(markerSt);
  } catch {
    return false;
  }
}

function resolveRuntimeMode(envValue, persistedValue, registryValue) {
  if (envValue !== undefined && envValue !== null && String(envValue).trim() !== '') {
    // Fail closed on unrecognized runtime env mode rather than enabling unintended prefixing.
    return tryNormalizeToolingMode(envValue) || 'disabled';
  }
  if (persistedValue) return persistedValue;
  if (registryValue) return registryValue;
  return 'auto';
}

function resolveToolingState(cwd = process.cwd(), env = process.env) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const persisted = readPersistedToolingConfig(effectiveEnv);
  const crewReg = readCrewRegistryTooling(effectiveEnv);

  const stDisabledByEnv = isStDisabledEnv(effectiveEnv);
  const stDisabledFlag = String(effectiveEnv.CREW_SLOPTIMIZE_ENABLED || '').trim() === '0';
  const graphDisabledFlag = String(effectiveEnv.CREW_GRAPH_NAVIGATION_ENABLED || '').trim() === '0';

  const sloptimizeMode = resolveRuntimeMode(
    effectiveEnv.CREW_SLOPTIMIZE_MODE,
    persisted.sloptimize,
    crewReg.sloptimize
  );
  const graphNavigationMode = resolveRuntimeMode(
    effectiveEnv.CREW_GRAPH_NAVIGATION_MODE,
    persisted.graphNavigation,
    crewReg.graphNavigation
  );

  const stBin = findExecutableOnPath('st', effectiveEnv);
  const rustygraphifyBin = findExecutableOnPath('rustygraphify', effectiveEnv);
  const hasLocalGraph = hasVerifiedLocalGraph(cwd);
  const hasSlopServer = Boolean(
    (effectiveEnv.SLOP_SERVER_URL && String(effectiveEnv.SLOP_SERVER_URL).trim()) ||
      hasLocalSloptimizeMarker(cwd)
  );

  let sloptimizeActive = false;
  let sloptimizeReason = 'st-absent';
  if (stDisabledByEnv) {
    sloptimizeReason = 'ST_DISABLED=1';
  } else if (stDisabledFlag || sloptimizeMode === 'disabled') {
    sloptimizeReason = 'disabled';
  } else if (stBin) {
    sloptimizeActive = true;
    sloptimizeReason = 'active';
  }

  let graphNavigationActive = false;
  let graphNavigationReason = 'repo-unconfigured';
  if (graphDisabledFlag || graphNavigationMode === 'disabled') {
    graphNavigationReason = 'disabled';
  } else if (!stBin && !rustygraphifyBin) {
    graphNavigationReason = 'tools-absent';
  } else if (hasLocalGraph || hasSlopServer) {
    graphNavigationActive = true;
    graphNavigationReason = hasLocalGraph ? 'graph-local' : 'server-configured';
  }

  const sloptimizePromptPath = sloptimizeActive
    ? validatePromptFilePath(effectiveEnv.CREW_SLOPTIMIZE_PROMPT) ||
      persisted.sloptimizePromptPath ||
      crewReg.sloptimizePromptPath ||
      null
    : null;

  const graphNavigationPromptPath = graphNavigationActive
    ? validatePromptFilePath(effectiveEnv.CREW_GRAPH_NAVIGATION_PROMPT) ||
      persisted.graphNavigationPromptPath ||
      crewReg.graphNavigationPromptPath ||
      null
    : null;

  return {
    sloptimizeMode,
    graphNavigationMode,
    sloptimizeActive,
    sloptimizeReason,
    graphNavigationActive,
    graphNavigationReason,
    stDetected: Boolean(stBin),
    rustygraphifyDetected: Boolean(rustygraphifyBin),
    hasLocalGraph,
    hasSlopServer,
    sloptimizePromptPath,
    graphNavigationPromptPath,
  };
}

function formatToolingDirective(state) {
  if (!state || typeof state !== 'object') return '';
  const stPart = state.sloptimizeActive
    ? 'st=on (prefix cmds with st; lazy-load $CREW_SLOPTIMIZE_PROMPT if needed)'
    : `st=off (${state.sloptimizeReason}; ordinary cmds, zero st prefixing)`;
  const gnPart = state.graphNavigationActive
    ? 'graph-nav=on (lazy-load $CREW_GRAPH_NAVIGATION_PROMPT for cross-file audits)'
    : `graph-nav=off (${state.graphNavigationReason}; ordinary search)`;
  return `Tooling: ${stPart} · ${gnPart}`;
}

function formatShellCommand(command, runtimeState) {
  if (typeof command !== 'string') return '';
  const raw = command.trim();
  if (!raw || TOOLING_CONTROL_RE.test(raw)) return '';
  const isActive = Boolean(
    runtimeState &&
      (runtimeState.sloptimizeActive === true ||
        (runtimeState.sloptimize && runtimeState.sloptimize.active === true))
  );
  if (!isActive) return raw;
  if (/^(?:st(?:\s|$)|ST_DISABLED=1\s+)/.test(raw)) {
    return raw;
  }
  return `st ${raw}`;
}

function lazyLoadToolingPrompt(kind, cwdOrOptions = process.cwd(), env = process.env) {
  let effectiveCwd = process.cwd();
  let effectiveEnv = env && typeof env === 'object' ? env : process.env;
  if (isPlainObject(cwdOrOptions)) {
    effectiveCwd = cwdOrOptions.cwd || process.cwd();
    effectiveEnv = cwdOrOptions.env && typeof cwdOrOptions.env === 'object' ? cwdOrOptions.env : process.env;
  } else if (typeof cwdOrOptions === 'string' && cwdOrOptions) {
    effectiveCwd = cwdOrOptions;
  }

  const key = String(kind || '').trim().toLowerCase();
  const normalizedKind =
    key === 'sloptimize' || key === 'st'
      ? 'sloptimize'
      : key === 'graph-navigation' || key === 'graphnavigation' || key === 'graph-nav' || key === 'graph'
        ? 'graph-navigation'
        : null;

  if (!normalizedKind) {
    return {
      tool: key || 'unknown',
      loaded: false,
      active: false,
      reason: `unknown tooling prompt kind: ${key || 'empty'}`,
      path: null,
      content: null,
    };
  }

  const state = resolveToolingState(effectiveCwd, effectiveEnv);
  const active = normalizedKind === 'sloptimize' ? state.sloptimizeActive : state.graphNavigationActive;
  const stateReason = normalizedKind === 'sloptimize' ? state.sloptimizeReason : state.graphNavigationReason;
  const promptPath = normalizedKind === 'sloptimize' ? state.sloptimizePromptPath : state.graphNavigationPromptPath;

  if (!active) {
    return {
      tool: normalizedKind,
      loaded: false,
      active: false,
      reason: stateReason,
      path: null,
      content: null,
    };
  }

  if (!promptPath) {
    return {
      tool: normalizedKind,
      loaded: false,
      active: true,
      reason: 'prompt-not-configured',
      path: null,
      content: null,
    };
  }

  const safePath = validatePromptFilePath(promptPath);
  if (!safePath) {
    return {
      tool: normalizedKind,
      loaded: false,
      active: true,
      reason: 'prompt-invalid',
      path: null,
      content: null,
    };
  }

  try {
    const content = readRegularFileBounded(safePath, MAX_PROMPT_BYTES, `${normalizedKind} prompt`);
    return {
      tool: normalizedKind,
      loaded: true,
      active: true,
      reason: 'loaded',
      path: safePath,
      content,
    };
  } catch {
    return {
      tool: normalizedKind,
      loaded: false,
      active: true,
      reason: 'prompt-unreadable',
      path: null,
      content: null,
    };
  }
}

module.exports = {
  VALID_TOOLING_MODES,
  normalizeToolingMode,
  tryNormalizeToolingMode,
  validatePromptFilePath,
  findExecutableOnPath,
  readPersistedToolingConfig,
  readCrewRegistryTooling,
  isStDisabledEnv,
  resolveToolingState,
  formatToolingDirective,
  formatShellCommand,
  lazyLoadToolingPrompt,
};
