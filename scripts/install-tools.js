#!/usr/bin/env node
'use strict';
// MeasureUp Cross-Platform Local Analytics CLI Installer (macOS / Linux / Windows).
// Explicit, user-invoked installer for optional local analytics binaries and isolated
// Python statistics packages (core: duckdb, jq; python-stats: uv, scipy, statsmodels).
// Never invoked automatically by hooks or engines.
// Security invariants:
//   - strict shell: false on every child process invocation (strict argv arrays, zero remote shell pipes)
//   - scrubbed child environment (strips NODE_OPTIONS, LD_PRELOAD, LD_LIBRARY_PATH, DYLD_*,
//     BASH_ENV, ENV, PROMPT_COMMAND, GIT_SSH_COMMAND, GIT_EXEC_PATH)
//   - rejects unsafe Windows shims (.ps1, metacharacters, control chars, unresolvable .cmd/.bat)
//   - compact --json output capped at <= 8 KiB (8192 bytes)

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  getHomeDir,
} = require('../lib/fs-safe');

const MAX_STDOUT_JSON_BYTES = 8192;
const MAX_SHIM_BYTES = 16384;
const VALID_CATEGORIES = Object.freeze(new Set(['core', 'python-stats', 'all']));
const ALLOWED_WIN_PATHEXT = Object.freeze(['.exe', '.cmd', '.bat', '.com']);
const ALLOWED_WIN_PATHEXT_SET = new Set(ALLOWED_WIN_PATHEXT);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SHELL_METACHAR_RE = /[&|;<>^%!`$\r\n\0"'()\t]/;
const CMD_BATCH_EXT_RE = /\.(?:cmd|bat)[\s.]*$/i;
const PS1_EXT_RE = /\.ps1[\s.]*$/i;
const SHIM_TARGET_UNSAFE_RE = /["\x00-\x1f\x7f%!]/;

const SCRUBBED_ENV_KEYS = Object.freeze(new Set([
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
]));

const TOOL_CATALOG = Object.freeze({
  duckdb: Object.freeze({
    id: 'duckdb',
    category: 'core',
    kind: 'binary',
    binaries: Object.freeze(['duckdb']),
    description: 'Embedded SQL/analytics engine for local cohort & ledger queries',
  }),
  jq: Object.freeze({
    id: 'jq',
    category: 'core',
    kind: 'binary',
    binaries: Object.freeze(['jq']),
    description: 'JSON filtering CLI for telemetry & audit inspection',
  }),
  uv: Object.freeze({
    id: 'uv',
    category: 'python-stats',
    kind: 'binary',
    binaries: Object.freeze(['uv']),
    description: 'Fast Python tool and isolated virtual environment runner',
  }),
  scipy: Object.freeze({
    id: 'scipy',
    category: 'python-stats',
    kind: 'python-package',
    packageName: 'scipy',
    binaries: Object.freeze([]),
    description: 'Statistical distributions & hypothesis testing in isolated uv venv',
  }),
  statsmodels: Object.freeze({
    id: 'statsmodels',
    category: 'python-stats',
    kind: 'python-package',
    packageName: 'statsmodels',
    binaries: Object.freeze([]),
    description: 'Statistical modeling & power analysis in isolated uv venv',
  }),
});

const VENV_PYTHON_TOKEN = '{{VENV_PYTHON}}';

const TOOL_INSTALL_RECIPES = Object.freeze({
  duckdb: Object.freeze({
    homepage: 'https://duckdb.org/docs/installation/',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'duckdb']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'duckdb']) }),
      Object.freeze({ manager: 'pacman', args: Object.freeze(['-S', '--noconfirm', 'duckdb']), needsRoot: true }),
      Object.freeze({ manager: 'dnf', args: Object.freeze(['install', '-y', 'duckdb']), needsRoot: true }),
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'duckdb']), needsRoot: true }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze(['install', '--id', 'DuckDB.cli', '-e', '--accept-package-agreements', '--accept-source-agreements']),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'duckdb']) }),
      Object.freeze({ manager: 'choco', args: Object.freeze(['install', 'duckdb', '-y']) }),
    ]),
  }),
  jq: Object.freeze({
    homepage: 'https://jqlang.org/download/',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'jq']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'jq']) }),
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'jq']), needsRoot: true }),
      Object.freeze({ manager: 'dnf', args: Object.freeze(['install', '-y', 'jq']), needsRoot: true }),
      Object.freeze({ manager: 'pacman', args: Object.freeze(['-S', '--noconfirm', 'jq']), needsRoot: true }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze(['install', '--id', 'jqlang.jq', '-e', '--accept-package-agreements', '--accept-source-agreements']),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'jq']) }),
      Object.freeze({ manager: 'choco', args: Object.freeze(['install', 'jq', '-y']) }),
    ]),
  }),
  uv: Object.freeze({
    homepage: 'https://docs.astral.sh/uv/getting-started/installation/',
    darwin: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'uv']) }),
    ]),
    linux: Object.freeze([
      Object.freeze({ manager: 'brew', args: Object.freeze(['install', 'uv']) }),
      Object.freeze({ manager: 'pacman', args: Object.freeze(['-S', '--noconfirm', 'uv']), needsRoot: true }),
      Object.freeze({ manager: 'dnf', args: Object.freeze(['install', '-y', 'uv']), needsRoot: true }),
      Object.freeze({ manager: 'apt', args: Object.freeze(['install', '-y', 'uv']), needsRoot: true }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'winget',
        args: Object.freeze(['install', '--id', 'astral-sh.uv', '-e', '--accept-package-agreements', '--accept-source-agreements']),
      }),
      Object.freeze({ manager: 'scoop', args: Object.freeze(['install', 'uv']) }),
      Object.freeze({ manager: 'choco', args: Object.freeze(['install', 'uv', '-y']) }),
    ]),
  }),
  scipy: Object.freeze({
    homepage: 'https://scipy.org/install/',
    darwin: Object.freeze([
      Object.freeze({
        manager: 'uv',
        args: Object.freeze(['pip', 'install', '--python', VENV_PYTHON_TOKEN, 'scipy']),
        requiresVenv: true,
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({
        manager: 'uv',
        args: Object.freeze(['pip', 'install', '--python', VENV_PYTHON_TOKEN, 'scipy']),
        requiresVenv: true,
      }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'uv',
        args: Object.freeze(['pip', 'install', '--python', VENV_PYTHON_TOKEN, 'scipy']),
        requiresVenv: true,
      }),
    ]),
  }),
  statsmodels: Object.freeze({
    homepage: 'https://www.statsmodels.org/stable/install.html',
    darwin: Object.freeze([
      Object.freeze({
        manager: 'uv',
        args: Object.freeze(['pip', 'install', '--python', VENV_PYTHON_TOKEN, 'statsmodels']),
        requiresVenv: true,
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({
        manager: 'uv',
        args: Object.freeze(['pip', 'install', '--python', VENV_PYTHON_TOKEN, 'statsmodels']),
        requiresVenv: true,
      }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'uv',
        args: Object.freeze(['pip', 'install', '--python', VENV_PYTHON_TOKEN, 'statsmodels']),
        requiresVenv: true,
      }),
    ]),
  }),
});

const PACKAGE_MANAGER_BINARIES = Object.freeze({
  brew: Object.freeze(['brew']),
  uv: Object.freeze(['uv']),
  apt: Object.freeze(['apt-get']),
  dnf: Object.freeze(['dnf']),
  pacman: Object.freeze(['pacman']),
  winget: Object.freeze(['winget']),
  scoop: Object.freeze(['scoop']),
  choco: Object.freeze(['choco']),
  sudo: Object.freeze(['sudo']),
});

function scrubChildEnv(env = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(env || {})) {
    if (!SCRUBBED_ENV_KEYS.has(key.toUpperCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

function filterWindowsPathext(pathextEnv) {
  if (typeof pathextEnv !== 'string' || pathextEnv.trim().length === 0) {
    return [...ALLOWED_WIN_PATHEXT];
  }
  const seen = new Set();
  const filtered = [];
  for (const raw of pathextEnv.split(';')) {
    const ext = raw.trim().toLowerCase();
    if (!ext || seen.has(ext)) continue;
    if (ALLOWED_WIN_PATHEXT_SET.has(ext)) {
      seen.add(ext);
      filtered.push(ext);
    }
  }
  return filtered.length > 0 ? filtered : [...ALLOWED_WIN_PATHEXT];
}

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

function validateSafeSpawnSpec(binPath, args) {
  if (typeof binPath !== 'string' || !binPath.trim() || !Array.isArray(args)) {
    return { ok: false, error: 'Invalid spawn specification: expected non-empty binary path and args array' };
  }
  if (CONTROL_CHAR_RE.test(binPath)) {
    return { ok: false, error: 'Rejected executable path containing control characters' };
  }
  if (PS1_EXT_RE.test(binPath)) {
    return { ok: false, error: 'Rejected unsafe Windows PowerShell (.ps1) shim' };
  }
  if (SHIM_TARGET_UNSAFE_RE.test(binPath) || /\\$/.test(binPath)) {
    return { ok: false, error: 'Rejected executable path with unsafe metacharacters or trailing backslash' };
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || CONTROL_CHAR_RE.test(arg)) {
      return { ok: false, error: 'Rejected command argument containing control characters' };
    }
  }

  if (CMD_BATCH_EXT_RE.test(binPath)) {
    if (/[\s.\\]$/.test(binPath)) {
      return { ok: false, error: 'Rejected Windows .cmd/.bat shim with trailing dot, space, or backslash' };
    }
    if (SHELL_METACHAR_RE.test(binPath)) {
      return { ok: false, error: 'Rejected Windows .cmd/.bat shim containing shell metacharacters' };
    }
    for (const arg of args) {
      if (SHELL_METACHAR_RE.test(arg) || /\\$/.test(arg)) {
        return { ok: false, error: 'Rejected Windows .cmd/.bat argument containing shell metacharacters' };
      }
    }
    const resolved = resolveCmdShim(binPath);
    if (!resolved) {
      return {
        ok: false,
        error: 'Rejected unresolvable Windows .cmd/.bat shim without verified Node entrypoint',
      };
    }
    return {
      ok: true,
      binary: resolved.command,
      args: [resolved.scriptPath, ...args],
      shell: false,
      resolvedFromShim: true,
    };
  }

  return {
    ok: true,
    binary: binPath,
    args: [...args],
    shell: false,
    resolvedFromShim: false,
  };
}

function resolvePythonStatsVenvDir(env = process.env, platform = process.platform) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const explicit = typeof safeEnv.MEASUREUP_PYTHON_STATS_VENV === 'string'
    ? safeEnv.MEASUREUP_PYTHON_STATS_VENV.trim()
    : '';
  if (explicit) {
    if (CONTROL_CHAR_RE.test(explicit)) {
      throw new Error('Invalid MEASUREUP_PYTHON_STATS_VENV: control characters are not allowed');
    }
    return path.resolve(explicit);
  }
  const home = getHomeDir(safeEnv);
  if (platform === 'win32') {
    const localAppData = typeof safeEnv.LOCALAPPDATA === 'string' && safeEnv.LOCALAPPDATA.trim()
      ? safeEnv.LOCALAPPDATA.trim()
      : path.join(home, 'AppData', 'Local');
    return path.join(localAppData, 'measureup', 'python-stats');
  }
  const xdgData = typeof safeEnv.XDG_DATA_HOME === 'string' && safeEnv.XDG_DATA_HOME.trim()
    ? safeEnv.XDG_DATA_HOME.trim()
    : path.join(home, '.local', 'share');
  return path.join(xdgData, 'measureup', 'python-stats');
}

function resolvePythonStatsInterpreter(venvDir, platform = process.platform) {
  return platform === 'win32'
    ? path.join(venvDir, 'Scripts', 'python.exe')
    : path.join(venvDir, 'bin', 'python');
}

function findExecutable(binName, env = process.env, options = {}) {
  if (typeof binName !== 'string' || !binName || CONTROL_CHAR_RE.test(binName)) return null;
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const platform = options.platform || process.platform;
  const isWin = platform === 'win32';
  const home = getHomeDir(safeEnv);
  const pathSep = isWin ? ';' : ':';
  const pathVar = safeEnv.PATH || safeEnv.Path || '';
  const rawDirs = String(pathVar).split(pathSep).filter(Boolean);

  let extraDirs = [];
  if (options.includeDefaultDirs !== false) {
    if (isWin) {
      extraDirs = [
        path.join(home, 'scoop', 'shims'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
      ];
    } else {
      const brewPrefix = typeof safeEnv.HOMEBREW_PREFIX === 'string' && safeEnv.HOMEBREW_PREFIX.trim()
        ? path.join(safeEnv.HOMEBREW_PREFIX.trim(), 'bin')
        : null;
      extraDirs = [
        ...(platform === 'darwin' ? ['/opt/homebrew/bin'] : []),
        ...(brewPrefix ? [brewPrefix] : []),
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
      ];
    }
  }

  const dirs = [...new Set([...rawDirs, ...extraDirs])];
  const exts = isWin ? filterWindowsPathext(safeEnv.PATHEXT) : [''];

  for (const dir of dirs) {
    if (CONTROL_CHAR_RE.test(dir)) continue;
    for (const ext of exts) {
      const candidate = isWin && ext && !binName.toLowerCase().endsWith(ext)
        ? path.join(dir, `${binName}${ext}`)
        : path.join(dir, binName);
      if (PS1_EXT_RE.test(candidate)) continue;
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Continue scanning PATH candidates
      }
    }
  }
  return null;
}

function detectPackageManagers(env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const detected = {};
  for (const [mgr, bins] of Object.entries(PACKAGE_MANAGER_BINARIES)) {
    for (const bin of bins) {
      const found = findExecutable(bin, env, {
        platform,
        includeDefaultDirs: options.includeDefaultDirs,
      });
      if (found) {
        detected[mgr] = found;
        break;
      }
    }
  }
  return detected;
}

function detectPythonPackage(packageName, env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const venvDir = options.venvDir || resolvePythonStatsVenvDir(env, platform);
  try {
    assertNoAncestorSymlinks(venvDir, 'python-stats venv');
    const venvSt = assertNotSymlinkIfExists(venvDir, 'python-stats venv');
    if (!venvSt || !venvSt.isDirectory()) return null;

    if (platform === 'win32') {
      const pkgInit = path.join(venvDir, 'Lib', 'site-packages', packageName, '__init__.py');
      const st = fs.statSync(pkgInit);
      return st.isFile() ? path.dirname(pkgInit) : null;
    }

    const libDir = path.join(venvDir, 'lib');
    if (!fs.existsSync(libDir)) return null;
    const entries = fs.readdirSync(libDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('python')) continue;
      const pkgInit = path.join(libDir, entry.name, 'site-packages', packageName, '__init__.py');
      try {
        const st = fs.statSync(pkgInit);
        if (st.isFile()) return path.dirname(pkgInit);
      } catch {
        // Check next python version directory
      }
    }
  } catch {
    return null;
  }
  return null;
}

function detectToolInstalled(toolId, env = process.env, options = {}) {
  const spec = TOOL_CATALOG[toolId];
  if (!spec) return null;
  if (spec.kind === 'python-package') {
    return detectPythonPackage(spec.packageName, env, options);
  }
  for (const bin of spec.binaries) {
    const found = findExecutable(bin, env, options);
    if (found) return found;
  }
  return null;
}

function normalizePlatform(rawPlatform) {
  const p = String(rawPlatform || process.platform).trim().toLowerCase();
  if (p === 'macos' || p === 'mac' || p === 'osx' || p === 'darwin') return 'darwin';
  if (p === 'linux') return 'linux';
  if (p === 'windows' || p === 'win' || p === 'win32') return 'win32';
  throw new Error(`Unsupported platform "${rawPlatform}". Expected darwin, linux, or win32.`);
}

function selectTargetTools({ tools = [], categories = [] } = {}) {
  const allIds = Object.keys(TOOL_CATALOG);
  const wantedCats = new Set();
  let wantsAllCategories = false;
  for (const cat of categories) {
    if (!VALID_CATEGORIES.has(cat)) {
      throw new Error(`Unknown category "${cat}". Valid categories: core, python-stats, all`);
    }
    if (cat === 'all') {
      wantsAllCategories = true;
    } else {
      wantedCats.add(cat);
    }
  }
  if (tools.length > 0) {
    const unknown = tools.filter((id) => !TOOL_CATALOG[id]);
    if (unknown.length > 0) {
      throw new Error(`Unknown tool ID(s): ${unknown.join(', ')}. Valid IDs: ${allIds.join(', ')}`);
    }
    return [...new Set(tools)];
  }
  if (categories.length === 0 || wantsAllCategories) {
    return allIds;
  }
  return allIds.filter((id) => wantedCats.has(TOOL_CATALOG[id].category));
}

function resolveInstallCommand(toolId, {
  platform = process.platform,
  managers = {},
  noSudo = false,
  isRoot = (typeof process.getuid === 'function' ? process.getuid() === 0 : false),
  venvDir = null,
} = {}) {
  const plat = normalizePlatform(platform);
  const recipe = TOOL_INSTALL_RECIPES[toolId];
  if (!recipe) return null;
  const strategies = recipe[plat] || [];
  const effectiveVenvDir = venvDir || resolvePythonStatsVenvDir(process.env, plat);
  const venvPython = resolvePythonStatsInterpreter(effectiveVenvDir, plat);

  for (const strat of strategies) {
    const mgrBin = managers[strat.manager];
    if (!mgrBin) continue;

    const expandedArgs = strat.args.map((arg) => (arg === VENV_PYTHON_TOKEN ? venvPython : arg));

    if (strat.needsRoot && plat === 'linux' && !isRoot) {
      if (noSudo || !managers.sudo) continue;
      return {
        manager: strat.manager,
        binary: managers.sudo,
        args: [mgrBin, ...expandedArgs],
        display: `sudo ${path.basename(mgrBin)} ${expandedArgs.join(' ')}`,
        requiresVenv: Boolean(strat.requiresVenv),
        venvDir: strat.requiresVenv ? effectiveVenvDir : null,
        note: strat.note || null,
        homepage: recipe.homepage,
      };
    }

    return {
      manager: strat.manager,
      binary: mgrBin,
      args: expandedArgs,
      display: `${path.basename(mgrBin)} ${expandedArgs.join(' ')}`,
      requiresVenv: Boolean(strat.requiresVenv),
      venvDir: strat.requiresVenv ? effectiveVenvDir : null,
      note: strat.note || null,
      homepage: recipe.homepage,
    };
  }

  return {
    manager: null,
    binary: null,
    args: [],
    display: null,
    requiresVenv: false,
    venvDir: null,
    note: `No supported package manager found for ${toolId} on ${plat}${noSudo && plat === 'linux' ? ' (with --no-sudo)' : ''}. Install manually: ${recipe.homepage}`,
    homepage: recipe.homepage,
    suggestedManagers: [...new Set(strategies.map((s) => s.manager))],
  };
}

function buildInstallPlan(options = {}) {
  const env = options.env || process.env;
  const platform = normalizePlatform(options.platform || process.platform);
  const venvDir = options.venvDir || resolvePythonStatsVenvDir(env, platform);
  const managers = options.managers || detectPackageManagers(env, {
    platform,
    includeDefaultDirs: options.includeDefaultDirs,
  });
  const selectedIds = selectTargetTools({
    tools: options.tools || [],
    categories: options.categories || [],
  });
  const noSudo = Boolean(options.noSudo);
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' ? process.getuid() === 0 : false);

  const items = selectedIds.map((id) => {
    const spec = TOOL_CATALOG[id];
    const installedPath = options.skipDetectInstalled
      ? null
      : detectToolInstalled(id, env, {
        platform,
        venvDir,
        includeDefaultDirs: options.includeDefaultDirs,
      });
    const plan = resolveInstallCommand(id, { platform, managers, noSudo, isRoot, venvDir });
    return {
      id,
      category: spec.category,
      kind: spec.kind,
      installed: Boolean(installedPath),
      installedPath: installedPath || null,
      action: installedPath
        ? 'already-installed'
        : (plan && plan.binary ? 'install' : 'manual-required'),
      manager: plan ? plan.manager : null,
      binary: plan ? plan.binary : null,
      args: plan ? plan.args : [],
      command: plan ? plan.display : null,
      requiresVenv: Boolean(plan && plan.requiresVenv),
      venvDir: (plan && plan.venvDir) || null,
      note: plan ? plan.note : null,
      homepage: plan ? plan.homepage : null,
      suggestedManagers: (plan && plan.suggestedManagers) || [],
    };
  });

  return {
    platform,
    noSudo,
    venvDir,
    managers: Object.keys(managers).sort(),
    totalSelected: items.length,
    alreadyInstalled: items.filter((i) => i.installed).length,
    toInstall: items.filter((i) => i.action === 'install').length,
    manualRequired: items.filter((i) => i.action === 'manual-required').length,
    items,
  };
}

function compactResultRecord(rec) {
  const out = {
    id: rec.id,
    category: rec.category,
    installed: rec.installed,
    action: rec.action,
    status: rec.status,
    ok: rec.ok,
  };
  if (rec.installedPath) out.installedPath = rec.installedPath;
  if (rec.manager) out.manager = rec.manager;
  if (rec.command) out.command = rec.command;
  if (typeof rec.exitCode === 'number') out.exitCode = rec.exitCode;
  if (rec.error) out.error = rec.error;
  if (rec.note) out.note = rec.note;
  if (Array.isArray(rec.suggestedManagers) && rec.suggestedManagers.length > 0) {
    out.suggestedManagers = rec.suggestedManagers;
  }
  return out;
}

function executeInstallPlan(plan, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const checkOnly = Boolean(options.checkOnly);
  const env = scrubChildEnv(options.env || process.env);
  const spawnFn = options.spawnFn || spawnSync;
  const failFast = Boolean(options.failFast);
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || 300000);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

  const results = [];
  for (const item of plan.items) {
    if (item.action === 'already-installed') {
      const rec = { ...item, status: 'skipped-installed', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'manual-required' || !item.binary) {
      const rec = { ...item, status: 'manual-required', ok: false };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (dryRun) {
      const rec = { ...item, status: 'would-install', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }

    const specCheck = validateSafeSpawnSpec(item.binary, item.args);
    if (!specCheck.ok) {
      const rec = {
        ...item,
        status: 'failed',
        ok: false,
        exitCode: -1,
        error: specCheck.error,
      };
      results.push(rec);
      if (onProgress) onProgress(rec);
      if (failFast) break;
      continue;
    }

    if (item.requiresVenv && item.venvDir) {
      const venvPython = resolvePythonStatsInterpreter(item.venvDir, plan.platform);
      if (!fs.existsSync(venvPython)) {
        try {
          assertNoAncestorSymlinks(item.venvDir, 'python-stats venv');
        } catch (err) {
          const rec = {
            ...item,
            status: 'failed',
            ok: false,
            exitCode: -1,
            error: err && err.message ? err.message : String(err),
          };
          results.push(rec);
          if (onProgress) onProgress(rec);
          if (failFast) break;
          continue;
        }
        const venvSpec = validateSafeSpawnSpec(item.binary, ['venv', item.venvDir]);
        if (!venvSpec.ok) {
          const rec = {
            ...item,
            status: 'failed',
            ok: false,
            exitCode: -1,
            error: venvSpec.error,
          };
          results.push(rec);
          if (onProgress) onProgress(rec);
          if (failFast) break;
          continue;
        }
        const venvRes = spawnFn(venvSpec.binary, venvSpec.args, {
          env,
          encoding: 'utf8',
          timeout: timeoutMs,
          shell: false,
          stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
        });
        if (venvRes.error || venvRes.status !== 0) {
          const rec = {
            ...item,
            status: 'failed',
            ok: false,
            exitCode: typeof venvRes.status === 'number' ? venvRes.status : -1,
            error: venvRes.error
              ? venvRes.error.message
              : String(venvRes.stderr || venvRes.stdout || 'failed to create uv venv').trim().slice(0, 300),
          };
          results.push(rec);
          if (onProgress) onProgress(rec);
          if (failFast) break;
          continue;
        }
      }
    }

    const res = spawnFn(specCheck.binary, specCheck.args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    const ok = !res.error && res.status === 0;
    const rec = {
      ...item,
      status: ok ? 'installed' : 'failed',
      ok,
      exitCode: typeof res.status === 'number' ? res.status : -1,
      error: res.error
        ? res.error.message
        : (!ok ? String(res.stderr || res.stdout || '').trim().slice(0, 300) : null),
    };
    results.push(rec);
    if (onProgress) onProgress(rec);
    if (!ok && failFast) break;
  }

  const installedCount = results.filter((r) => r.status === 'installed').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const manualCount = results.filter((r) => r.status === 'manual-required').length;

  return {
    mode: checkOnly ? 'check' : (dryRun ? 'dry-run' : 'install'),
    platform: plan.platform,
    noSudo: Boolean(plan.noSudo),
    dryRun,
    managers: plan.managers,
    venvDir: plan.venvDir,
    summary: {
      total: plan.totalSelected,
      alreadyInstalled: plan.alreadyInstalled,
      installed: installedCount,
      wouldInstall: results.filter((r) => r.status === 'would-install').length,
      failed: failedCount,
      manualRequired: manualCount,
    },
    results: results.map(compactResultRecord),
  };
}

function formatCompactJsonOutput(report, maxBytes = MAX_STDOUT_JSON_BYTES) {
  const pretty = JSON.stringify(report, null, 2);
  if (Buffer.byteLength(`${pretty}\n`, 'utf8') <= maxBytes) {
    return pretty;
  }
  const compact = JSON.stringify(report);
  if (Buffer.byteLength(`${compact}\n`, 'utf8') <= maxBytes) {
    return compact;
  }
  const trimmed = {
    ...report,
    truncated: true,
    results: (report.results || []).map((r) => ({
      id: r.id,
      category: r.category,
      installed: r.installed,
      action: r.action,
      status: r.status,
      ok: r.ok,
      ...(r.manager ? { manager: r.manager } : {}),
      ...(r.error ? { error: String(r.error).slice(0, 120) } : {}),
    })),
  };
  const fallback = JSON.stringify(trimmed);
  if (Buffer.byteLength(`${fallback}\n`, 'utf8') <= maxBytes) {
    return fallback;
  }
  return JSON.stringify({
    mode: report.mode,
    platform: report.platform,
    dryRun: report.dryRun,
    summary: report.summary,
    truncated: true,
  });
}

function parseCsvArg(rawValue, flagName) {
  if (typeof rawValue !== 'string' || !rawValue.trim()) {
    throw new Error(`Missing value for ${flagName}`);
  }
  const parts = rawValue.split(',').map((s) => s.trim().toLowerCase());
  if (parts.some((p) => !p)) {
    throw new Error(`Empty value in ${flagName}: "${rawValue}"`);
  }
  return parts;
}

function parseCliArgs(argv = []) {
  const opts = {
    dryRun: false,
    checkOnly: false,
    json: false,
    noSudo: false,
    failFast: false,
    help: false,
    platform: null,
    categories: [],
    tools: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') {
      opts.dryRun = true;
    } else if (a === '--check' || a === '--list') {
      opts.checkOnly = true;
      opts.dryRun = true;
    } else if (a === '--json') {
      opts.json = true;
    } else if (a === '--no-sudo') {
      opts.noSudo = true;
    } else if (a === '--fail-fast') {
      opts.failFast = true;
    } else if (a === '-h' || a === '--help') {
      opts.help = true;
    } else if (a === '--platform') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --platform (expected darwin, linux, or win32)');
      }
      opts.platform = argv[++i];
    } else if (a.startsWith('--platform=')) {
      const val = a.slice('--platform='.length);
      if (!val.trim()) {
        throw new Error('Missing value for --platform (expected darwin, linux, or win32)');
      }
      opts.platform = val;
    } else if (a === '--category' || a === '--categories') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${a} (expected core, python-stats, or all)`);
      }
      opts.categories.push(...parseCsvArg(argv[++i], a));
    } else if (a.startsWith('--category=') || a.startsWith('--categories=')) {
      const val = a.slice(a.indexOf('=') + 1);
      opts.categories.push(...parseCsvArg(val, '--category'));
    } else if (a === '--tool' || a === '--tools') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${a}`);
      }
      opts.tools.push(...parseCsvArg(argv[++i], a));
    } else if (a.startsWith('--tool=') || a.startsWith('--tools=')) {
      const val = a.slice(a.indexOf('=') + 1);
      opts.tools.push(...parseCsvArg(val, '--tools'));
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log([
    'MeasureUp Cross-Platform Local Analytics CLI Installer (macOS / Linux / Windows)',
    '',
    'Usage: node scripts/install-tools.js [options]  (or: npm run install:tools -- [options])',
    '',
    'Options:',
    '  --check, --list                 Show installed vs. missing status without installing',
    '  --dry-run                       Preview exact install plan without mutating disk',
    '  --category <csv>                Filter by category: core, python-stats, all',
    '  --tools <csv>                   Select specific tool IDs: duckdb, jq, uv, scipy, statsmodels',
    '  --platform <darwin|linux|win32> Override OS target for inspection/dry-run',
    '  --no-sudo                       Skip Linux root package managers (user-space only)',
    '  --fail-fast                     Stop on first install failure',
    '  --json                          Output compact machine-readable JSON summary (<= 8 KiB)',
    '  -h, --help                      Show this help text',
    '',
    'Tool catalog:',
    '  core:         duckdb, jq',
    '  python-stats: uv, scipy, statsmodels (isolated uv venv)',
    '',
    'Note: MeasureUp NEVER auto-installs external binaries; this script runs only on explicit invocation.',
  ].join('\n'));
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[measureup-install-tools] ${err.message}`);
    process.exit(1);
  }
  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  let plan;
  try {
    plan = buildInstallPlan({
      platform: opts.platform || process.platform,
      categories: opts.categories,
      tools: opts.tools,
      noSudo: opts.noSudo,
    });
  } catch (err) {
    console.error(`[measureup-install-tools] ${err.message}`);
    process.exit(1);
  }

  if (!opts.json) {
    console.log(
      `MeasureUp Local Analytics Installer (${plan.platform}) — detected package managers: ${plan.managers.join(', ') || 'none'}`
    );
  }

  const report = executeInstallPlan(plan, {
    dryRun: opts.dryRun,
    checkOnly: opts.checkOnly,
    failFast: opts.failFast,
    inheritStdio: !opts.json && !opts.dryRun,
    onProgress: (rec) => {
      if (opts.json) return;
      if (rec.status === 'skipped-installed') {
        console.log(`  [ok]      ${rec.id.padEnd(12)} (${rec.category.padEnd(12)}) installed at ${rec.installedPath}`);
      } else if (rec.status === 'would-install') {
        console.log(`  [plan]    ${rec.id.padEnd(12)} (${rec.category.padEnd(12)}) -> ${rec.command}`);
      } else if (rec.status === 'installed') {
        console.log(`  [added]   ${rec.id.padEnd(12)} (${rec.category.padEnd(12)}) installed via ${rec.manager}`);
      } else if (rec.status === 'manual-required') {
        console.log(`  [manual]  ${rec.id.padEnd(12)} (${rec.category.padEnd(12)}) ${rec.note}`);
      } else {
        console.log(`  [failed]  ${rec.id.padEnd(12)} (${rec.category.padEnd(12)}) ${rec.command} -> ${rec.error || `exit ${rec.exitCode}`}`);
      }
    },
  });

  if (opts.json) {
    console.log(formatCompactJsonOutput(report, MAX_STDOUT_JSON_BYTES));
  } else {
    const s = report.summary;
    console.log('');
    console.log(
      `Summary: total=${s.total} installed=${s.alreadyInstalled + s.installed} `
      + (opts.dryRun ? `wouldInstall=${s.wouldInstall} ` : `newlyInstalled=${s.installed} failed=${s.failed} `)
      + `manualRequired=${s.manualRequired}`
    );
  }

  if (!opts.dryRun && report.summary.failed > 0) {
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  MAX_STDOUT_JSON_BYTES,
  VALID_CATEGORIES,
  ALLOWED_WIN_PATHEXT,
  SCRUBBED_ENV_KEYS,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  scrubChildEnv,
  filterWindowsPathext,
  resolveCmdShim,
  validateSafeSpawnSpec,
  resolvePythonStatsVenvDir,
  resolvePythonStatsInterpreter,
  findExecutable,
  detectPackageManagers,
  detectPythonPackage,
  detectToolInstalled,
  normalizePlatform,
  selectTargetTools,
  resolveInstallCommand,
  buildInstallPlan,
  executeInstallPlan,
  formatCompactJsonOutput,
  parseCliArgs,
};
