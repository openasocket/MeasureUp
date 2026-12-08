'use strict';
// Configurable tri-state tooling policy (auto | enabled | disabled) for
// SlopTimize (`st`) token savings and CrewGraph (`crew-graph`) codebase graph
// navigation with Option A solo-to-CrewFlashMob ownership handoff and read-only
// legacy `.propellerhead-graph/graph.json` / `rustygraphify-out/graph.json` fallback.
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
const OWNER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOOLING_CONTROL_RE = /[\r\n\0]/;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_CREW_REGISTRY_BYTES = 1024 * 1024;
const MAX_PROMPT_BYTES = 128 * 1024;
const MAX_OWNER_FILE_BYTES = 16 * 1024;
const MAX_GRAPH_BYTES = 16 * 1024 * 1024;
const MAX_PATH_ENTRIES = 128;
const SAFE_WIN_PATHEXT = new Set(['.exe', '.cmd', '.bat']);

const FLASHMOB_OWNER = 'crew-flashmob';
const MEASUREUP_GRAPH_OWNER = 'measureup';
const CREW_GRAPH_BINARY = 'crew-graph';
const CREW_GRAPH_REPO_URL = 'https://github.com/openasocket/crew-graph';
const CREW_GRAPH_STORE_REL = '.crew/graph.json';

const LOCAL_GRAPH_CANDIDATES = Object.freeze([
  Object.freeze({ dir: '.crew', file: 'graph.json', rel: '.crew/graph.json', source: 'crew-graph' }),
  Object.freeze({
    dir: '.propellerhead-graph',
    file: 'graph.json',
    rel: '.propellerhead-graph/graph.json',
    source: 'propeller-graph',
  }),
  Object.freeze({
    dir: 'rustygraphify-out',
    file: 'graph.json',
    rel: 'rustygraphify-out/graph.json',
    source: 'rustygraphify',
  }),
]);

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

function isValidOwnerId(raw) {
  return typeof raw === 'string' && OWNER_ID_RE.test(raw.trim());
}

function isRegularExecutableNoSymlink(candidatePath, platform = process.platform, label = 'code-graph binary') {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || TOOLING_CONTROL_RE.test(candidatePath)) {
    return false;
  }
  try {
    const resolved = path.resolve(candidatePath);
    assertNoAncestorSymlinks(resolved, label);
    const st = assertNotSymlinkIfExists(resolved, label);
    if (!st || !st.isFile()) return false;
    if (platform !== 'win32') {
      if ((st.mode & 0o111) === 0) return false;
      fs.accessSync(resolved, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findCrewGraphExecutable(env = process.env, opts = {}) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const platform = (opts && opts.platform) || process.platform;
  const fromPath = findExecutableOnPath(CREW_GRAPH_BINARY, effectiveEnv, { platform });
  if (fromPath) return fromPath;

  const isWin = platform === 'win32';
  const binNames = isWin ? ['crew-graph.exe', 'crew-graph'] : ['crew-graph'];
  const fallbackDirs = [];
  const home = getHomeDir(effectiveEnv);
  if (home && !TOOLING_CONTROL_RE.test(home)) {
    fallbackDirs.push(path.join(home, '.local', 'bin'));
    fallbackDirs.push(path.join(home, '.cargo', 'bin'));
  }
  try {
    const crewDir = resolveCrewConfigDir(effectiveEnv);
    if (crewDir && !TOOLING_CONTROL_RE.test(crewDir)) {
      fallbackDirs.push(path.join(crewDir, 'bin'));
    }
  } catch {
    // ignore
  }

  for (const dir of [...new Set(fallbackDirs)]) {
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      if (isRegularExecutableNoSymlink(candidate, platform, 'crew-graph binary')) {
        return path.resolve(candidate);
      }
    }
  }
  return null;
}

function findPropellerGraphExecutable(env = process.env, opts = {}) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const platform = (opts && opts.platform) || process.platform;
  const fromPath = findExecutableOnPath('propeller-graph', effectiveEnv, { platform });
  if (fromPath) return fromPath;

  const isWin = platform === 'win32';
  const binNames = isWin ? ['propeller-graph.exe', 'propeller-graph'] : ['propeller-graph'];
  const fallbackDirs = [];
  const home = getHomeDir(effectiveEnv);
  if (home && !TOOLING_CONTROL_RE.test(home)) {
    fallbackDirs.push(path.join(home, '.cargo', 'bin'));
  }
  const configBase = resolveConfigBase(effectiveEnv);
  if (configBase && !TOOLING_CONTROL_RE.test(configBase)) {
    fallbackDirs.push(path.join(configBase, 'propellerhead', 'bin'));
  }

  for (const dir of [...new Set(fallbackDirs)]) {
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      if (isRegularExecutableNoSymlink(candidate, platform, 'propeller-graph binary')) {
        return path.resolve(candidate);
      }
    }
  }
  return null;
}

function readGraphOwner(env = process.env, opts = {}) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const empty = {
    exists: false,
    owner: null,
    ownedByFlashmob: false,
    version: null,
    binary: CREW_GRAPH_BINARY,
    storePath: CREW_GRAPH_STORE_REL,
    repoUrl: CREW_GRAPH_REPO_URL,
    updatedAt: null,
    ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
    symlinkRejected: false,
  };
  try {
    const crewDir = opts && opts.crewConfigDir
      ? path.resolve(opts.crewConfigDir)
      : resolveCrewConfigDir(effectiveEnv);
    const ownerPath = path.join(crewDir, 'graph-owner.json');
    assertNoAncestorSymlinks(ownerPath, 'graph-owner.json');
    const st = assertNotSymlinkIfExists(ownerPath, 'graph-owner.json');
    if (!st || !st.isFile()) return empty;

    const parsed = readJsonObjectBounded(ownerPath, MAX_OWNER_FILE_BYTES, 'graph-owner.json');
    const owner = isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
    return {
      exists: true,
      owner,
      ownedByFlashmob: owner === FLASHMOB_OWNER,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      binary: typeof parsed.binary === 'string' ? parsed.binary : CREW_GRAPH_BINARY,
      storePath: typeof parsed.storePath === 'string' ? parsed.storePath : CREW_GRAPH_STORE_REL,
      repoUrl: typeof parsed.repoUrl === 'string' ? parsed.repoUrl : CREW_GRAPH_REPO_URL,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      ownerFile: '$CREW_CONFIG_DIR/graph-owner.json',
      symlinkRejected: false,
    };
  } catch (err) {
    const msg = err && err.message ? String(err.message) : '';
    const isSymlink = /symlink|ELOOP/i.test(msg) || (err && err.code === 'ELOOP');
    if (opts && opts.throwOnSymlink && isSymlink) {
      throw err;
    }
    return { ...empty, symlinkRejected: isSymlink };
  }
}

function readLocalGraphOwner(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  try {
    const resolvedCwd = path.resolve(cwd);
    const crewDir = path.join(resolvedCwd, '.crew');
    const dirSt = assertNotSymlinkIfExists(crewDir, '.crew');
    if (!dirSt || !dirSt.isDirectory()) return null;
    const graphPath = path.join(crewDir, 'graph.json');
    assertNoAncestorSymlinks(graphPath, CREW_GRAPH_STORE_REL, resolvedCwd);
    const st = assertNotSymlinkIfExists(graphPath, CREW_GRAPH_STORE_REL);
    if (!st || !st.isFile()) return null;
    const parsed = readJsonObjectBounded(graphPath, MAX_GRAPH_BYTES, CREW_GRAPH_STORE_REL);
    return isValidOwnerId(parsed.owner) ? parsed.owner.trim() : null;
  } catch {
    return null;
  }
}

function resolveGraphOwnership(cwd = process.cwd(), env = process.env, opts = {}) {
  const globalOwner = readGraphOwner(env, opts);
  const repoOwner = readLocalGraphOwner(cwd);

  if (globalOwner.ownedByFlashmob || repoOwner === FLASHMOB_OWNER) {
    return {
      owner: FLASHMOB_OWNER,
      ownedByFlashmob: true,
      ownerSource: globalOwner.ownedByFlashmob ? 'global' : 'repo',
      canWriteGraph: false,
      buildCommand: 'crew-flashmob graph refresh',
      refreshCommand: 'crew-flashmob graph refresh',
      globalOwner,
      repoOwner,
    };
  }

  return {
    owner: repoOwner || globalOwner.owner || MEASUREUP_GRAPH_OWNER,
    ownedByFlashmob: false,
    ownerSource: repoOwner ? 'repo' : (globalOwner.owner ? 'global' : 'solo'),
    canWriteGraph: true,
    buildCommand: `crew-graph build --json --owner ${MEASUREUP_GRAPH_OWNER} --respect-owner`,
    refreshCommand: `crew-graph build --json --owner ${MEASUREUP_GRAPH_OWNER} --respect-owner`,
    globalOwner,
    repoOwner,
  };
}

function buildCrewGraphArgs(subcommand = 'build', extraArgs = []) {
  const cmd = String(subcommand || 'build').trim();
  const base = [cmd];
  if (cmd === 'build' || cmd === 'refresh' || cmd === 'index') {
    base.push('--json', '--owner', MEASUREUP_GRAPH_OWNER, '--respect-owner');
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    for (const arg of extraArgs) {
      if (typeof arg === 'string' && arg.length > 0 && !TOOLING_CONTROL_RE.test(arg)) {
        base.push(arg);
      }
    }
  }
  return base;
}

function findVerifiedLocalGraph(cwd) {
  if (!cwd || typeof cwd !== 'string') return null;
  let resolvedCwd;
  try {
    resolvedCwd = path.resolve(cwd);
  } catch {
    return null;
  }
  for (const cand of LOCAL_GRAPH_CANDIDATES) {
    try {
      const outDir = path.join(resolvedCwd, cand.dir);
      const dirSt = assertNotSymlinkIfExists(outDir, cand.dir);
      if (!dirSt || !dirSt.isDirectory()) continue;
      const graphPath = path.join(outDir, cand.file);
      assertNoAncestorSymlinks(graphPath, cand.rel, resolvedCwd);
      const graphSt = assertNotSymlinkIfExists(graphPath, cand.rel);
      if (graphSt && graphSt.isFile()) {
        return {
          path: graphPath,
          relativePath: cand.rel,
          source: cand.source,
        };
      }
    } catch {
      // Fail closed on symlinks/unreadable candidate and continue checking fallbacks
    }
  }
  return null;
}

function hasVerifiedLocalGraph(cwd) {
  return Boolean(findVerifiedLocalGraph(cwd));
}

function readVerifiedLocalGraph(cwd) {
  const found = findVerifiedLocalGraph(cwd);
  if (!found) return null;
  try {
    const raw = readJsonObjectBounded(found.path, MAX_GRAPH_BYTES, found.relativePath);
    const rawNodes = Array.isArray(raw.nodes) ? raw.nodes : [];
    const rawEdges = Array.isArray(raw.edges)
      ? raw.edges
      : Array.isArray(raw.links)
        ? raw.links
        : [];
    const schema = typeof raw.schema === 'string' && raw.schema.trim() ? raw.schema.trim() : null;
    const owner = isValidOwnerId(raw.owner) ? raw.owner.trim() : null;
    const nodes = rawNodes
      .filter((n) => isPlainObject(n))
      .map((n) => {
        const file =
          typeof n.file === 'string' && n.file
            ? n.file
            : typeof n.path === 'string' && n.path
              ? n.path
              : typeof n.id === 'string'
                ? n.id
                : '';
        const id = typeof n.id === 'string' && n.id ? n.id : file;
        return { ...n, id, file };
      })
      .filter((n) => n.id || n.file);
    const edges = rawEdges
      .filter((e) => isPlainObject(e))
      .map((e) => {
        const from =
          typeof e.from === 'string' && e.from
            ? e.from
            : typeof e.source === 'string'
              ? e.source
              : '';
        const to =
          typeof e.to === 'string' && e.to
            ? e.to
            : typeof e.target === 'string'
              ? e.target
              : '';
        return { ...e, from, to };
      })
      .filter((e) => e.from && e.to);
    const resolvedSource =
      schema === 'crew.code-graph.v1'
        ? 'crew-graph'
        : schema === 'propellerhead.code-graph.v1'
          ? 'propeller-graph'
          : found.source;
    return {
      source: resolvedSource,
      schema,
      owner,
      relativePath: found.relativePath,
      path: found.path,
      nodes,
      edges,
      summary: isPlainObject(raw.summary) ? raw.summary : null,
    };
  } catch {
    return null;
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
  const crewGraphBin = findCrewGraphExecutable(effectiveEnv);
  const propellerGraphBin = findPropellerGraphExecutable(effectiveEnv);
  const rustygraphifyBin = findExecutableOnPath('rustygraphify', effectiveEnv);
  const localGraph = findVerifiedLocalGraph(cwd);
  const hasLocalGraph = Boolean(localGraph);
  const graphOwnership = resolveGraphOwnership(cwd, effectiveEnv);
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
  } else if (!stBin && !crewGraphBin && !propellerGraphBin && !rustygraphifyBin) {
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
    crewGraphDetected: Boolean(crewGraphBin),
    propellerGraphDetected: Boolean(propellerGraphBin),
    rustygraphifyDetected: Boolean(rustygraphifyBin),
    hasLocalGraph,
    localGraphPath: localGraph ? localGraph.relativePath : null,
    localGraphSource: localGraph ? localGraph.source : null,
    graphOwner: graphOwnership.owner,
    graphOwnedByFlashmob: graphOwnership.ownedByFlashmob,
    graphCanWrite: graphOwnership.canWriteGraph,
    graphBuildCommand: graphOwnership.buildCommand,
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
    ? (state.graphOwnedByFlashmob
      ? 'graph-nav=on (owner=crew-flashmob ro; refresh: crew-flashmob graph refresh; lazy-load $CREW_GRAPH_NAVIGATION_PROMPT)'
      : 'graph-nav=on (crew-graph --owner measureup --respect-owner; lazy-load $CREW_GRAPH_NAVIGATION_PROMPT)')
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
  FLASHMOB_OWNER,
  MEASUREUP_GRAPH_OWNER,
  CREW_GRAPH_BINARY,
  CREW_GRAPH_REPO_URL,
  CREW_GRAPH_STORE_REL,
  LOCAL_GRAPH_CANDIDATES,
  normalizeToolingMode,
  tryNormalizeToolingMode,
  validatePromptFilePath,
  findExecutableOnPath,
  findCrewGraphExecutable,
  findPropellerGraphExecutable,
  readGraphOwner,
  readLocalGraphOwner,
  resolveGraphOwnership,
  buildCrewGraphArgs,
  findVerifiedLocalGraph,
  hasVerifiedLocalGraph,
  readVerifiedLocalGraph,
  readPersistedToolingConfig,
  readCrewRegistryTooling,
  isStDisabledEnv,
  resolveToolingState,
  formatToolingDirective,
  formatShellCommand,
  lazyLoadToolingPrompt,
};
