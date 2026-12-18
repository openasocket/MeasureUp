#!/usr/bin/env node
'use strict';
// MeasureUp Cross-Platform Local Analytics CLI Installer (macOS / Linux / Windows).
// Explicit, user-invoked installer for optional local analytics & code-graph binaries
// and isolated Python statistics packages (core: duckdb, jq; python-stats: uv, scipy,
// statsmodels; graph: crew-graph).
// Never invoked automatically by hooks or engines.
// Security invariants:
//   - strict shell: false on every child process invocation (strict argv arrays, zero remote shell pipes)
//   - scrubbed child environment (strips NODE_OPTIONS, LD_PRELOAD, LD_LIBRARY_PATH, DYLD_*,
//     BASH_ENV, ENV, PROMPT_COMMAND, GIT_SSH_COMMAND, GIT_EXEC_PATH)
//   - SHA-256-verified prebuilt release downloads (allowlisted GitHub HTTPS hosts only)
//   - rejects unsafe Windows shims (.ps1, metacharacters, control chars, unresolvable .cmd/.bat)
//   - compact --json output capped at <= 8 KiB (8192 bytes)

const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  getHomeDir,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');
const { readGraphOwner, FLASHMOB_OWNER } = require('../hooks/tooling');

const MAX_STDOUT_JSON_BYTES = 8192;
const MAX_SHIM_BYTES = 16384;
const MAX_RELEASE_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_RELEASE_BINARY_BYTES = 16 * 1024 * 1024;
const MAX_SHA256SUMS_BYTES = 64 * 1024;
const MAX_HTTPS_REDIRECTS = 5;
const CREW_GRAPH_REPO_URL = 'https://github.com/openasocket/crew-graph';
const CREW_GRAPH_RELEASE_BASE_URL = 'https://github.com/openasocket/crew-graph/releases/latest/download';
const MIN_CREW_GRAPH_VERSION = '0.4.0';
const DEFAULT_VERSION_TIMEOUT_MS = 3000;
const SEMVER_TOKEN_RE = /^v?(\d{1,5})\.(\d{1,5})\.(\d{1,5})(?:-([0-9A-Za-z.-]{1,32}))?$/;
const CREW_GRAPH_ALLOWED_HOSTS = Object.freeze(new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]));
const CREW_GRAPH_RELEASE_ASSETS = Object.freeze({
  'darwin-arm64': Object.freeze({
    asset: 'crew-graph-aarch64-apple-darwin.tar.gz',
    binaryName: 'crew-graph',
    format: 'tar.gz',
  }),
  'darwin-x64': Object.freeze({
    asset: 'crew-graph-x86_64-apple-darwin.tar.gz',
    binaryName: 'crew-graph',
    format: 'tar.gz',
  }),
  'linux-x64': Object.freeze({
    asset: 'crew-graph-x86_64-unknown-linux-gnu.tar.gz',
    binaryName: 'crew-graph',
    format: 'tar.gz',
  }),
  'linux-arm64': Object.freeze({
    asset: 'crew-graph-aarch64-unknown-linux-gnu.tar.gz',
    binaryName: 'crew-graph',
    format: 'tar.gz',
  }),
  'win32-x64': Object.freeze({
    asset: 'crew-graph-x86_64-pc-windows-msvc.zip',
    binaryName: 'crew-graph.exe',
    format: 'zip',
  }),
});
const VALID_CATEGORIES = Object.freeze(new Set(['core', 'python-stats', 'graph', 'all']));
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
  'crew-graph': Object.freeze({
    id: 'crew-graph',
    category: 'graph',
    kind: 'binary',
    binaries: Object.freeze(['crew-graph']),
    minVersion: MIN_CREW_GRAPH_VERSION,
    description: 'Standalone pure-Rust 25-language code-graph builder (AGPL-3.0-only) producing .crew/graph.json',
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
  'crew-graph': Object.freeze({
    homepage: CREW_GRAPH_REPO_URL,
    darwin: Object.freeze([
      Object.freeze({
        manager: 'github-release',
        args: Object.freeze([]),
        releaseTool: 'crew-graph',
        note: 'Downloads SHA-256-verified prebuilt crew-graph binary from openasocket/crew-graph releases into ~/.local/bin.',
      }),
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/crew-graph.git',
          '--locked',
          'crew-graph',
        ]),
        note: 'Builds crew-graph (25 languages, zero C deps) from source into ~/.cargo/bin (requires Rust 1.80+).',
      }),
    ]),
    linux: Object.freeze([
      Object.freeze({
        manager: 'github-release',
        args: Object.freeze([]),
        releaseTool: 'crew-graph',
        note: 'Downloads SHA-256-verified prebuilt crew-graph binary from openasocket/crew-graph releases into ~/.local/bin.',
      }),
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/crew-graph.git',
          '--locked',
          'crew-graph',
        ]),
        note: 'Builds crew-graph (25 languages, zero C deps) from source into ~/.cargo/bin (requires Rust 1.80+).',
      }),
    ]),
    win32: Object.freeze([
      Object.freeze({
        manager: 'github-release',
        args: Object.freeze([]),
        releaseTool: 'crew-graph',
        note: 'Downloads SHA-256-verified prebuilt crew-graph.exe from openasocket/crew-graph releases into %USERPROFILE%\\.local\\bin.',
      }),
      Object.freeze({
        manager: 'cargo',
        args: Object.freeze([
          'install',
          '--git',
          'https://github.com/openasocket/crew-graph.git',
          '--locked',
          'crew-graph',
        ]),
        note: 'Builds crew-graph (25 languages, zero C deps) from source into %USERPROFILE%\\.cargo\\bin (requires Rust 1.80+).',
      }),
    ]),
  }),
});

const PACKAGE_MANAGER_BINARIES = Object.freeze({
  brew: Object.freeze(['brew']),
  cargo: Object.freeze(['cargo']),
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

function isEnclaveBlocked(env = process.env, explicitEnclave = false) {
  if (explicitEnclave === true) return true;
  if (!env || typeof env !== 'object') return false;
  const enc = String(env.CREW_ENCLAVE || '').trim().toLowerCase();
  const noNet = String(env.CREW_NO_NETWORK || '').trim().toLowerCase();
  return enc === '1' || enc === 'true' || enc === 'yes' || noNet === '1' || noNet === 'true' || noNet === 'yes';
}

function parseSemverParts(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const m = trimmed.match(SEMVER_TOKEN_RE);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  const prerelease = m[4] || '';
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`,
  };
}

function parseCrewGraphVersion(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const bounded = raw.slice(0, 512);
  for (const tok of bounded.split(/[\s,();]+/)) {
    if (!tok) continue;
    const parsed = parseSemverParts(tok);
    if (parsed) return parsed.normalized;
  }
  return null;
}

function compareSemver(a, b) {
  const pa = parseSemverParts(String(a || ''));
  const pb = parseSemverParts(String(b || ''));
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (!pa.prerelease) return 1;
  if (!pb.prerelease) return -1;
  return pa.prerelease < pb.prerelease ? -1 : 1;
}

function getCrewGraphVersion(binPath, options = {}) {
  if (typeof binPath !== 'string' || !binPath.trim()) return null;
  const env = options.env || process.env;
  const spawnFn = typeof options.spawnFn === 'function' ? options.spawnFn : spawnSync;
  const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
    ? Math.min(options.timeoutMs, 10000)
    : DEFAULT_VERSION_TIMEOUT_MS;
  try {
    const res = spawnFn(binPath, ['--version'], {
      encoding: 'utf8',
      shell: false,
      env: scrubChildEnv(env),
      timeout: timeoutMs,
      maxBuffer: 16 * 1024,
    });
    if (!res || res.error || res.status !== 0) return null;
    return parseCrewGraphVersion(`${String(res.stdout || '')}\n${String(res.stderr || '')}`);
  } catch {
    return null;
  }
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
    let crewBinDir = null;
    try {
      crewBinDir = path.join(resolveCrewConfigDir(safeEnv), 'bin');
    } catch {
      crewBinDir = null;
    }
    if (isWin) {
      extraDirs = [
        path.join(home, 'scoop', 'shims'),
        path.join(home, '.local', 'bin'),
        path.join(home, '.cargo', 'bin'),
        ...(crewBinDir ? [crewBinDir] : []),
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
        ...(crewBinDir ? [crewBinDir] : []),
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

function resolveCrewGraphReleaseSpec(platform = process.platform, arch = process.arch) {
  const plat = normalizePlatform(platform);
  const rawArch = String(arch || process.arch).trim().toLowerCase();
  const normArch = rawArch === 'aarch64' ? 'arm64' : (rawArch === 'amd64' ? 'x64' : rawArch);
  const key = `${plat}-${normArch}`;
  const entry = CREW_GRAPH_RELEASE_ASSETS[key];
  if (!entry) return null;
  return {
    platform: plat,
    arch: normArch,
    asset: entry.asset,
    binaryName: entry.binaryName,
    format: entry.format,
    archiveUrl: `${CREW_GRAPH_RELEASE_BASE_URL}/${entry.asset}`,
    sumsUrl: `${CREW_GRAPH_RELEASE_BASE_URL}/SHA256SUMS.txt`,
  };
}

function resolveCrewGraphInstallDir(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const home = getHomeDir(safeEnv);
  return path.join(home, '.local', 'bin');
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const hash = match[1].toLowerCase();
    const filename = path.posix.basename(match[2].trim().replace(/\\/g, '/'));
    if (filename) map.set(filename, hash);
  }
  return map;
}

function verifyBufferSha256(buffer, expectedHex) {
  if (!Buffer.isBuffer(buffer) || typeof expectedHex !== 'string' || !/^[a-fA-F0-9]{64}$/.test(expectedHex)) {
    return false;
  }
  const actualHex = crypto.createHash('sha256').update(buffer).digest('hex');
  return crypto.timingSafeEqual(
    Buffer.from(actualHex, 'utf8'),
    Buffer.from(expectedHex.toLowerCase(), 'utf8')
  );
}

function extractBinaryFromTarGz(gzBuffer, targetBinaryName) {
  const tarBuf = zlib.gunzipSync(gzBuffer, { maxOutputLength: MAX_RELEASE_BINARY_BYTES * 2 });
  let offset = 0;
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeStr = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = sizeStr ? Number.parseInt(sizeStr, 8) : 0;
    const typeFlag = header[156];
    offset += 512;

    if (!Number.isFinite(size) || size < 0 || size > MAX_RELEASE_BINARY_BYTES || offset + size > tarBuf.length) {
      throw new Error('Malformed or oversized tar entry in crew-graph release archive');
    }

    const normalized = fullName.replace(/\\/g, '/').replace(/^\.\//, '');
    const segments = normalized.split('/').filter(Boolean);
    if (normalized.startsWith('/') || segments.includes('..')) {
      throw new Error(`Rejected unsafe tar path in crew-graph release archive: ${fullName}`);
    }

    const isRegular = typeFlag === 0 || typeFlag === 48; // '\0' or '0'
    if (isRegular && path.posix.basename(normalized) === targetBinaryName) {
      return Buffer.from(tarBuf.subarray(offset, offset + size));
    }

    offset += Math.ceil(size / 512) * 512;
  }
  throw new Error(`Binary "${targetBinaryName}" not found in crew-graph release archive`);
}

function extractBinaryFromZip(zipBuffer, targetBinaryName) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22) {
    throw new Error('Malformed ZIP archive for crew-graph release');
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuffer.length - 65557);
  for (let i = zipBuffer.length - 22; i >= minOffset; i -= 1) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP End of Central Directory not found in crew-graph release archive');
  }

  const cdEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;

  for (let idx = 0; idx < cdEntries; idx += 1) {
    if (cursor + 46 > zipBuffer.length || zipBuffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Malformed ZIP central directory header in crew-graph release archive');
    }
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const localOffset = zipBuffer.readUInt32LE(cursor + 42);
    const rawName = zipBuffer.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    const normalized = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
    const segments = normalized.split('/').filter(Boolean);
    if (normalized.startsWith('/') || segments.includes('..')) {
      throw new Error(`Rejected unsafe ZIP path in crew-graph release archive: ${rawName}`);
    }
    if (normalized.endsWith('/') || path.posix.basename(normalized) !== targetBinaryName) {
      continue;
    }
    if (uncompSize <= 0 || uncompSize > MAX_RELEASE_BINARY_BYTES) {
      throw new Error('Refusing invalid crew-graph binary size inside ZIP archive');
    }
    if (localOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('Malformed ZIP local file header in crew-graph release archive');
    }
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > zipBuffer.length) {
      throw new Error('Truncated ZIP entry in crew-graph release archive');
    }
    const compBuf = zipBuffer.subarray(dataStart, dataStart + compSize);
    let outBuf;
    if (method === 0) {
      outBuf = Buffer.from(compBuf);
    } else if (method === 8) {
      outBuf = zlib.inflateRawSync(compBuf, { maxOutputLength: MAX_RELEASE_BINARY_BYTES });
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) in crew-graph release archive`);
    }
    if (outBuf.length !== uncompSize) {
      throw new Error('Decompressed crew-graph binary size mismatch');
    }
    return outBuf;
  }
  throw new Error(`Binary "${targetBinaryName}" not found in crew-graph release archive`);
}

function fetchHttpsBuffer(rawUrl, maxBytes, redirectsLeft = MAX_HTTPS_REDIRECTS) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch {
      reject(new Error(`Invalid download URL: ${rawUrl}`));
      return;
    }
    if (parsed.protocol !== 'https:' || !CREW_GRAPH_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
      reject(new Error(`Rejected non-allowlisted download URL host: ${parsed.hostname}`));
      return;
    }

    const req = https.get(
      parsed,
      {
        headers: { 'User-Agent': 'measureup-install-tools' },
        timeout: 30000,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            reject(new Error('Too many HTTPS redirects downloading crew-graph release'));
            return;
          }
          const nextUrl = new URL(res.headers.location, parsed).toString();
          fetchHttpsBuffer(nextUrl, maxBytes, redirectsLeft - 1).then(resolve, reject);
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} downloading ${parsed.pathname}`));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > maxBytes) {
            req.destroy();
            reject(new Error(`Download exceeded ${maxBytes} byte safety cap`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks, total)));
        res.on('error', reject);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Timed out downloading crew-graph release'));
    });
    req.on('error', reject);
  });
}

async function installCrewGraphRelease(options = {}) {
  const env = options.env || process.env;
  if (isEnclaveBlocked(env, Boolean(options.enclave))) {
    throw new Error('Remote crew-graph release download blocked by enclave posture (--enclave / CREW_ENCLAVE=1 / CREW_NO_NETWORK=1)');
  }
  const platform = normalizePlatform(options.platform || process.platform);
  const arch = options.arch || process.arch;
  const spec = resolveCrewGraphReleaseSpec(platform, arch);
  if (!spec) {
    throw new Error(`No prebuilt crew-graph release asset for ${platform}/${arch}`);
  }
  const destDir = path.resolve(options.destDir || resolveCrewGraphInstallDir(env));
  const fetcher = typeof options.fetchFn === 'function' ? options.fetchFn : fetchHttpsBuffer;

  const sumsBuf = await fetcher(spec.sumsUrl, MAX_SHA256SUMS_BYTES);
  const sumsMap = parseSha256Sums(sumsBuf.toString('utf8'));
  const expectedSha = sumsMap.get(spec.asset);
  if (!expectedSha) {
    throw new Error(`SHA256SUMS.txt missing checksum entry for ${spec.asset}`);
  }

  const archiveBuf = await fetcher(spec.archiveUrl, MAX_RELEASE_ARCHIVE_BYTES);
  if (!verifyBufferSha256(archiveBuf, expectedSha)) {
    throw new Error(`SHA-256 verification failed for ${spec.asset}`);
  }

  const binaryBuf = spec.format === 'zip'
    ? extractBinaryFromZip(archiveBuf, spec.binaryName)
    : extractBinaryFromTarGz(archiveBuf, spec.binaryName);

  if (!binaryBuf || binaryBuf.length <= 0 || binaryBuf.length > MAX_RELEASE_BINARY_BYTES) {
    throw new Error('Extracted crew-graph binary failed size validation');
  }

  assertNoAncestorSymlinks(destDir, 'crew-graph install dir');
  const existingDir = assertNotSymlinkIfExists(destDir, 'crew-graph install dir');
  if (existingDir && !existingDir.isDirectory()) {
    throw new Error(`Refusing non-directory crew-graph install path: ${destDir}`);
  }
  fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });

  const destPath = path.join(destDir, spec.binaryName);
  assertNoAncestorSymlinks(destPath, 'crew-graph binary');
  assertNotSymlinkIfExists(destPath, 'crew-graph binary');
  writeAtomicNoFollow(destPath, binaryBuf, 'crew-graph binary', 0o755);

  return {
    ok: true,
    asset: spec.asset,
    sha256: expectedSha,
    installedPath: destPath,
    bytes: binaryBuf.length,
  };
}

function detectPackageManagers(env = process.env, options = {}) {
  const platform = normalizePlatform(options.platform || process.platform);
  const arch = options.arch || process.arch;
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
  if (options.includeReleaseManager !== false && resolveCrewGraphReleaseSpec(platform, arch)) {
    detected['github-release'] = process.execPath;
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
      throw new Error(`Unknown category "${cat}". Valid categories: core, python-stats, graph, all`);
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
  arch = process.arch,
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

    if (strat.manager === 'github-release' && strat.releaseTool === 'crew-graph') {
      const spec = resolveCrewGraphReleaseSpec(plat, arch);
      if (!spec) continue;
      return {
        manager: 'github-release',
        binary: mgrBin,
        args: [
          __filename,
          '--install-crew-graph-release',
          '--platform',
          spec.platform,
          '--arch',
          spec.arch,
        ],
        display: `download+sha256 ${spec.archiveUrl} -> ~/.local/bin/${spec.binaryName}`,
        requiresVenv: false,
        venvDir: null,
        note: strat.note || null,
        homepage: recipe.homepage,
      };
    }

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
  const arch = options.arch || process.arch;
  const venvDir = options.venvDir || resolvePythonStatsVenvDir(env, platform);
  const managers = options.managers || detectPackageManagers(env, {
    platform,
    arch,
    includeDefaultDirs: options.includeDefaultDirs,
    includeReleaseManager: options.includeReleaseManager,
  });
  const explicitTools = Array.isArray(options.tools) ? options.tools : [];
  const selectedIds = selectTargetTools({
    tools: explicitTools,
    categories: options.categories || [],
  });
  const noSudo = Boolean(options.noSudo);
  const upgrade = Boolean(options.upgrade);
  const enclave = isEnclaveBlocked(env, Boolean(options.enclave));
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' ? process.getuid() === 0 : false);
  const graphOwner = readGraphOwner(env);
  const explicitCrewGraph = explicitTools.includes('crew-graph');

  const items = selectedIds.map((id) => {
    const spec = TOOL_CATALOG[id];
    const installedPath = options.skipDetectInstalled
      ? null
      : detectToolInstalled(id, env, {
        platform,
        venvDir,
        includeDefaultDirs: options.includeDefaultDirs,
      });
    const installedVersion =
      installedPath && id === 'crew-graph' && !options.skipVersionProbe
        ? getCrewGraphVersion(installedPath, { env, spawnFn: options.versionSpawnFn })
        : null;
    const minVersion = spec.minVersion || null;
    const outdated = Boolean(
      installedVersion && minVersion && compareSemver(installedVersion, minVersion) < 0
    );

    if (id === 'crew-graph' && graphOwner.ownedByFlashmob) {
      if (installedPath && !(explicitCrewGraph && upgrade)) {
        const needsUpgradeHint = outdated || upgrade;
        return {
          id,
          category: spec.category,
          kind: spec.kind,
          installed: true,
          installedPath,
          installedVersion,
          minVersion,
          outdated,
          action: 'already-installed',
          managedBy: FLASHMOB_OWNER,
          manager: FLASHMOB_OWNER,
          binary: null,
          args: [],
          command: needsUpgradeHint ? 'crew-flashmob graph upgrade' : 'crew-flashmob graph status',
          requiresVenv: false,
          venvDir: null,
          note: needsUpgradeHint
            ? `Graph tooling is owned by crew-flashmob ($CREW_CONFIG_DIR/graph-owner.json)${outdated ? ` and crew-graph v${installedVersion} < v${minVersion}` : ''}. Run crew-flashmob graph upgrade.`
            : 'Graph tooling is owned by crew-flashmob ($CREW_CONFIG_DIR/graph-owner.json). Run crew-flashmob graph status or crew-flashmob graph refresh.',
          homepage: CREW_GRAPH_REPO_URL,
          suggestedManagers: [],
        };
      }
      if (!installedPath && !explicitCrewGraph) {
        return {
          id,
          category: spec.category,
          kind: spec.kind,
          installed: false,
          installedPath: null,
          installedVersion: null,
          minVersion,
          outdated: false,
          action: 'managed-by-owner',
          managedBy: FLASHMOB_OWNER,
          manager: FLASHMOB_OWNER,
          binary: null,
          args: [],
          command: 'crew-flashmob graph status',
          requiresVenv: false,
          venvDir: null,
          note: 'Graph tooling is owned by crew-flashmob ($CREW_CONFIG_DIR/graph-owner.json). Run crew-flashmob graph build / refresh (or pass --tools crew-graph to install explicitly).',
          homepage: CREW_GRAPH_REPO_URL,
          suggestedManagers: [],
        };
      }
    }

    const plan = resolveInstallCommand(id, { platform, arch, managers, noSudo, isRoot, venvDir });
    const rawFallback = id === 'crew-graph' && plan && plan.manager === 'github-release' && managers.cargo
      ? resolveInstallCommand(id, {
        platform,
        arch,
        managers: { cargo: managers.cargo },
        noSudo,
        isRoot,
        venvDir,
      })
      : null;

    const wantsUpgrade = Boolean(installedPath && upgrade);
    const withCargoForce = (entry) => {
      if (!entry || !wantsUpgrade || entry.manager !== 'cargo' || !Array.isArray(entry.args)) return entry;
      if (entry.args.includes('--force')) return entry;
      const args = [...entry.args.slice(0, -1), '--force', entry.args[entry.args.length - 1]];
      return {
        ...entry,
        args,
        display: `${path.basename(entry.binary || 'cargo')} ${args.join(' ')}`,
      };
    };
    const effectivePlan = withCargoForce(plan);
    const effectiveFallback = withCargoForce(rawFallback);

    let action;
    let note = effectivePlan ? effectivePlan.note : null;
    if (installedPath && !wantsUpgrade) {
      action = 'already-installed';
      if (outdated) {
        note = `crew-graph v${installedVersion} is below minimum v${minVersion}; run --upgrade --tools crew-graph (or crew-flashmob graph upgrade).`;
      }
    } else if (enclave) {
      action = 'blocked-enclave';
      note = 'Remote download/install blocked by enclave posture (--enclave / CREW_ENCLAVE=1 / CREW_NO_NETWORK=1).';
    } else if (effectivePlan && effectivePlan.binary) {
      action = wantsUpgrade ? 'upgrade' : 'install';
    } else {
      action = 'manual-required';
    }

    return {
      id,
      category: spec.category,
      kind: spec.kind,
      installed: Boolean(installedPath),
      installedPath: installedPath || null,
      installedVersion,
      minVersion,
      outdated,
      action,
      managedBy: null,
      manager: effectivePlan ? effectivePlan.manager : null,
      binary: effectivePlan ? effectivePlan.binary : null,
      args: effectivePlan ? effectivePlan.args : [],
      command: effectivePlan ? effectivePlan.display : null,
      fallback: effectiveFallback && effectiveFallback.binary ? effectiveFallback : null,
      requiresVenv: Boolean(effectivePlan && effectivePlan.requiresVenv),
      venvDir: (effectivePlan && effectivePlan.venvDir) || null,
      note,
      homepage: effectivePlan ? effectivePlan.homepage : null,
      suggestedManagers: (effectivePlan && effectivePlan.suggestedManagers) || [],
    };
  });

  return {
    platform,
    arch,
    noSudo,
    upgrade,
    enclave,
    venvDir,
    graphOwner: graphOwner.ownedByFlashmob ? FLASHMOB_OWNER : (graphOwner.owner || 'measureup'),
    managers: Object.keys(managers).sort(),
    totalSelected: items.length,
    alreadyInstalled: items.filter((i) => i.installed).length,
    outdated: items.filter((i) => i.outdated).length,
    managedByOwner: items.filter((i) => i.action === 'managed-by-owner').length,
    blockedEnclave: items.filter((i) => i.action === 'blocked-enclave').length,
    toInstall: items.filter((i) => i.action === 'install').length,
    toUpgrade: items.filter((i) => i.action === 'upgrade').length,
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
  if (rec.installedVersion) out.installedVersion = rec.installedVersion;
  if (rec.minVersion) out.minVersion = rec.minVersion;
  if (rec.outdated) out.outdated = true;
  if (rec.managedBy) out.managedBy = rec.managedBy;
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
    if (item.action === 'managed-by-owner') {
      const rec = { ...item, status: 'managed-by-owner', ok: true };
      results.push(rec);
      if (onProgress) onProgress(rec);
      continue;
    }
    if (item.action === 'blocked-enclave') {
      const rec = { ...item, status: 'blocked-enclave', ok: false };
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
      const rec = { ...item, status: item.action === 'upgrade' ? 'would-upgrade' : 'would-install', ok: true };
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

    let res = spawnFn(specCheck.binary, specCheck.args, {
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      shell: false,
      stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let ok = !res.error && res.status === 0;
    let activeManager = item.manager;
    let activeCommand = item.command;

    if (!ok && item.fallback && item.fallback.binary) {
      const fbCheck = validateSafeSpawnSpec(item.fallback.binary, item.fallback.args || []);
      if (fbCheck.ok) {
        res = spawnFn(fbCheck.binary, fbCheck.args, {
          env,
          encoding: 'utf8',
          timeout: timeoutMs,
          shell: false,
          stdio: options.inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
        });
        ok = !res.error && res.status === 0;
        activeManager = item.fallback.manager;
        activeCommand = item.fallback.display || item.command;
      }
    }

    const rec = {
      ...item,
      manager: activeManager,
      command: activeCommand,
      status: ok ? (item.action === 'upgrade' ? 'upgraded' : 'installed') : 'failed',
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

  const installedCount = results.filter((r) => r.status === 'installed' || r.status === 'upgraded').length;
  const upgradedCount = results.filter((r) => r.status === 'upgraded').length;
  const failedCount = results.filter((r) => r.status === 'failed').length;
  const manualCount = results.filter((r) => r.status === 'manual-required').length;
  const managedByOwnerCount = results.filter((r) => r.status === 'managed-by-owner').length;
  const blockedEnclaveCount = results.filter((r) => r.status === 'blocked-enclave').length;

  return {
    mode: checkOnly ? 'check' : (dryRun ? 'dry-run' : 'install'),
    platform: plan.platform,
    noSudo: Boolean(plan.noSudo),
    dryRun,
    enclave: Boolean(plan.enclave),
    graphOwner: plan.graphOwner || 'measureup',
    managers: plan.managers,
    venvDir: plan.venvDir,
    summary: {
      total: plan.totalSelected,
      alreadyInstalled: plan.alreadyInstalled,
      outdated: plan.outdated || 0,
      managedByOwner: managedByOwnerCount,
      blockedEnclave: blockedEnclaveCount,
      installed: installedCount,
      upgraded: upgradedCount,
      wouldInstall: results.filter((r) => r.status === 'would-install').length,
      wouldUpgrade: results.filter((r) => r.status === 'would-upgrade').length,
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
    upgrade: false,
    enclave: false,
    help: false,
    installCrewGraphRelease: false,
    platform: null,
    arch: null,
    dest: null,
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
    } else if (a === '--upgrade') {
      opts.upgrade = true;
    } else if (a === '--enclave') {
      opts.enclave = true;
    } else if (a === '--install-crew-graph-release') {
      opts.installCrewGraphRelease = true;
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
    } else if (a === '--arch') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --arch (expected arm64 or x64)');
      }
      opts.arch = argv[++i];
    } else if (a.startsWith('--arch=')) {
      const val = a.slice('--arch='.length);
      if (!val.trim()) {
        throw new Error('Missing value for --arch (expected arm64 or x64)');
      }
      opts.arch = val;
    } else if (a === '--dest') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --dest');
      }
      opts.dest = argv[++i];
    } else if (a.startsWith('--dest=')) {
      const val = a.slice('--dest='.length);
      if (!val.trim()) {
        throw new Error('Missing value for --dest');
      }
      opts.dest = val;
    } else if (a === '--category' || a === '--categories') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing value for ${a} (expected core, python-stats, graph, or all)`);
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
    '  --upgrade                       Reinstall/upgrade already-installed tools (e.g. crew-graph via release / cargo --force)',
    '  --enclave                       Hard-block remote downloads/installs (offline version check only)',
    '  --category <csv>                Filter by category: core, python-stats, graph, all',
    '  --tools <csv>                   Select specific tool IDs: duckdb, jq, uv, scipy, statsmodels, crew-graph',
    '  --platform <darwin|linux|win32> Override OS target for inspection/dry-run',
    '  --arch <arm64|x64>              Override CPU arch for crew-graph release inspection/dry-run',
    '  --no-sudo                       Skip Linux root package managers (user-space only)',
    '  --fail-fast                     Stop on first install failure',
    '  --json                          Output compact machine-readable JSON summary (<= 8 KiB)',
    '  -h, --help                      Show this help text',
    '',
    'Tool catalog:',
    '  core:         duckdb, jq',
    '  python-stats: uv, scipy, statsmodels (isolated uv venv)',
    '  graph:        crew-graph (standalone openasocket/crew-graph; defers to crew-flashmob when installed)',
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
  if (opts.installCrewGraphRelease) {
    installCrewGraphRelease({
      platform: opts.platform || process.platform,
      arch: opts.arch || process.arch,
      destDir: opts.dest || undefined,
      enclave: opts.enclave,
    })
      .then((res) => {
        if (opts.json) {
          console.log(JSON.stringify(res));
        } else {
          console.log(`Installed ${res.asset} (sha256=${res.sha256}) -> ${res.installedPath}`);
        }
      })
      .catch((err) => {
        console.error(`[measureup-install-tools] ${err && err.message ? err.message : String(err)}`);
        process.exit(1);
      });
    return;
  }

  let plan;
  try {
    plan = buildInstallPlan({
      platform: opts.platform || process.platform,
      arch: opts.arch || process.arch,
      categories: opts.categories,
      tools: opts.tools,
      noSudo: opts.noSudo,
      upgrade: opts.upgrade,
      enclave: opts.enclave,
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
        const verSuffix = rec.installedVersion
          ? ` (v${rec.installedVersion}${rec.outdated ? `, OUTDATED < v${rec.minVersion}; run --upgrade or crew-flashmob graph upgrade` : ''})`
          : '';
        console.log(`  [ok]      ${rec.id.padEnd(15)} (${rec.category.padEnd(12)}) installed at ${rec.installedPath}${verSuffix}`);
      } else if (rec.status === 'managed-by-owner') {
        console.log(`  [owner]   ${rec.id.padEnd(15)} (${rec.category.padEnd(12)}) managed by ${rec.managedBy} (${rec.command})`);
      } else if (rec.status === 'blocked-enclave') {
        console.log(`  [enclave] ${rec.id.padEnd(15)} (${rec.category.padEnd(12)}) ${rec.note}`);
      } else if (rec.status === 'would-install' || rec.status === 'would-upgrade') {
        console.log(`  [plan]    ${rec.id.padEnd(15)} (${rec.category.padEnd(12)}) -> ${rec.command}`);
      } else if (rec.status === 'installed' || rec.status === 'upgraded') {
        console.log(`  [added]   ${rec.id.padEnd(15)} (${rec.category.padEnd(12)}) ${rec.status} via ${rec.manager}`);
      } else if (rec.status === 'manual-required') {
        console.log(`  [manual]  ${rec.id.padEnd(15)} (${rec.category.padEnd(12)}) ${rec.note}`);
      } else {
        console.log(`  [failed]  ${rec.id.padEnd(15)} (${rec.category.padEnd(12)}) ${rec.command} -> ${rec.error || `exit ${rec.exitCode}`}`);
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
      + (s.managedByOwner > 0 ? `managedByOwner=${s.managedByOwner} ` : '')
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
  CREW_GRAPH_REPO_URL,
  CREW_GRAPH_RELEASE_BASE_URL,
  CREW_GRAPH_RELEASE_ASSETS,
  MIN_CREW_GRAPH_VERSION,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  scrubChildEnv,
  isEnclaveBlocked,
  parseSemverParts,
  parseCrewGraphVersion,
  compareSemver,
  getCrewGraphVersion,
  filterWindowsPathext,
  resolveCmdShim,
  validateSafeSpawnSpec,
  resolvePythonStatsVenvDir,
  resolvePythonStatsInterpreter,
  resolveCrewGraphReleaseSpec,
  resolveCrewGraphInstallDir,
  parseSha256Sums,
  verifyBufferSha256,
  extractBinaryFromTarGz,
  extractBinaryFromZip,
  installCrewGraphRelease,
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
