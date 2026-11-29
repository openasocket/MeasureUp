'use strict';
// Shared runtime helpers for every MeasureUp (Delta Dana / Delta Dave) hook:
// levels, personas (dana|dave), unified $CREW_CONFIG_DIR resolver, per-session atomic state,
// guard telemetry counters, bounded stdin I/O, rules loader, and 13-persona ensemble exports.
// Zero external dependencies, no network calls, writes only its own state files.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHash } = require('crypto');
const {
  CREW_PIPELINE_ORDER,
  CORE_PERSONA_PRIORITIES,
  CORE_PERSONA_IDS,
  CREW_STORE_FILES,
  NON_CORE_MIN_PRIORITY,
  MAX_DESCRIPTOR_BYTES,
  PERSONA_ID_RE,
  validatePersonaDescriptor,
  loadRegisteredPersonas,
  getDynamicPersonaRegistry,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('./ensemble');

const LEVELS = ['lite', 'full', 'paranoid'];
const DEFAULT_LEVEL = 'full';
const PERSONAS = ['dana', 'dave'];
const DEFAULT_PERSONA = 'dana';
const MAX_INPUT = 4 * 1024 * 1024;
const VALID_TOOLING_MODES = new Set(['auto', 'enabled', 'disabled']);
const SAFE_BIN_NAME_RE = /^[A-Za-z0-9._-]+$/;
const TOOLING_CONTROL_RE = /[\r\n\0]/;
const MAX_CREW_REGISTRY_BYTES = 1024 * 1024;

let atomicNonce = 0;

function normalizeLevel(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'ultra') return 'paranoid';
  return v === 'off' || LEVELS.includes(v) ? v : null;
}

function normalizePersona(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'dana' || v === 'delta-dana' || v === 'delta_dana' || v === 'delta dana') return 'dana';
  if (v === 'dave' || v === 'delta-dave' || v === 'delta_dave' || v === 'delta dave') return 'dave';
  return null;
}

function personaLabel(persona) {
  return normalizePersona(persona) === 'dave'
    ? 'Delta Dave (MeasureUp)'
    : 'Delta Dana (MeasureUp)';
}

function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

function configBase(env = process.env) {
  return env.XDG_CONFIG_HOME || path.join(homeDir(env), '.config');
}

function crewConfigDir(env = process.env) {
  return env.CREW_CONFIG_DIR || path.join(configBase(env), 'crew');
}

function claudeDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || path.join(homeDir(env), '.claude');
}

function telemetryDir(env = process.env) {
  return path.join(configBase(env), 'measureup', 'telemetry');
}

function configPath(env = process.env) {
  return path.join(configBase(env), 'measureup', 'config.json');
}

function readConfig(env = process.env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath(env), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

// Precedence: MEASUREUP_LEVEL > ~/.config/measureup/config.json > full.
function defaultLevel(env = process.env) {
  const fromEnv = normalizeLevel(env.MEASUREUP_LEVEL);
  if (fromEnv) return fromEnv;
  const cfg = readConfig(env);
  return normalizeLevel(cfg.defaultLevel !== undefined ? cfg.defaultLevel : cfg.level) || DEFAULT_LEVEL;
}

// Precedence: MEASUREUP_PERSONA > ~/.config/measureup/config.json > dana.
function defaultPersona(env = process.env) {
  const fromEnv = normalizePersona(env.MEASUREUP_PERSONA);
  if (fromEnv) return fromEnv;
  const cfg = readConfig(env);
  return normalizePersona(cfg.defaultPersona !== undefined ? cfg.defaultPersona : cfg.persona) || DEFAULT_PERSONA;
}

// One hashed file per session so parallel agents (Maestro, worktrees) never clobber each other.
function stateDir(env = process.env) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  return env.MEASUREUP_STATE_DIR || path.join(os.tmpdir(), `measureup-${uid}`);
}

function statePath(sessionId, env = process.env) {
  if (!sessionId) return null;
  const key = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 32);
  return path.join(stateDir(env), key);
}

function personaStatePath(sessionId, env = process.env) {
  if (!sessionId) return null;
  const key = createHash('sha256').update(`persona:${String(sessionId)}`).digest('hex').slice(0, 32);
  return path.join(stateDir(env), `${key}.persona`);
}

function writeAtomic(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}-${++atomicNonce}.tmp`;
  try {
    fs.writeFileSync(tmpFile, content, { encoding: 'utf8', mode });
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

function readLevel(sessionId, env = process.env) {
  const file = statePath(sessionId, env);
  if (file) {
    try {
      const value = normalizeLevel(fs.readFileSync(file, 'utf8'));
      if (value) return value;
    } catch {
      // No state written yet
    }
  }
  return defaultLevel(env);
}

function writeLevel(sessionId, level, env = process.env) {
  const normalized = normalizeLevel(level);
  if (!normalized) return null;
  const file = statePath(sessionId, env);
  if (file) {
    writeAtomic(file, normalized, 0o600);
  }
  try {
    writeAtomic(path.join(stateDir(env), '.measureup-active'), normalized, 0o600);
  } catch {
    // Best-effort marker update
  }
  return normalized;
}

function readPersona(sessionId, env = process.env) {
  const file = personaStatePath(sessionId, env);
  if (file) {
    try {
      const value = normalizePersona(fs.readFileSync(file, 'utf8'));
      if (value) return value;
    } catch {
      // No persona state written yet
    }
  }
  return defaultPersona(env);
}

function writePersona(sessionId, persona, env = process.env) {
  const normalized = normalizePersona(persona);
  if (!normalized) return null;
  const file = personaStatePath(sessionId, env);
  if (file) {
    writeAtomic(file, normalized, 0o600);
  }
  try {
    writeAtomic(path.join(stateDir(env), '.measureup-persona'), normalized, 0o600);
  } catch {
    // Best-effort marker update
  }
  return normalized;
}

function guardStatsPath(env = process.env) {
  return path.join(stateDir(env), 'guard-stats.json');
}

function recordGuardBlock(sessionId, kind, cwd = process.cwd(), env = process.env) {
  try {
    const file = guardStatsPath(env);
    let data = { total: 0, sessions: {}, projects: {}, byKind: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        data = {
          total: Number(parsed.total) || 0,
          sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
          projects: parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {},
          byKind: parsed.byKind && typeof parsed.byKind === 'object' ? parsed.byKind : {},
        };
      }
    } catch {
      // Fresh stats store
    }

    const sid = String(sessionId || 'default');
    const blockKind = String(kind || 'unknown');
    const proj = path.basename(path.resolve(cwd || process.cwd())) || 'default';

    data.total += 1;
    data.sessions[sid] = (Number(data.sessions[sid]) || 0) + 1;
    data.byKind[blockKind] = (Number(data.byKind[blockKind]) || 0) + 1;
    if (!data.projects[proj] || typeof data.projects[proj] !== 'object') {
      data.projects[proj] = { blocks: 0, byKind: {} };
    }
    if (!data.projects[proj].byKind || typeof data.projects[proj].byKind !== 'object') {
      data.projects[proj].byKind = {};
    }
    data.projects[proj].blocks = (Number(data.projects[proj].blocks) || 0) + 1;
    data.projects[proj].byKind[blockKind] = (Number(data.projects[proj].byKind[blockKind]) || 0) + 1;

    writeAtomic(file, JSON.stringify(data), 0o600);
    return data;
  } catch {
    return null;
  }
}

function readGuardStats(env = process.env) {
  try {
    const parsed = JSON.parse(fs.readFileSync(guardStatsPath(env), 'utf8'));
    if (parsed && typeof parsed === 'object') {
      return {
        total: Number(parsed.total) || 0,
        sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
        projects: parsed.projects && typeof parsed.projects === 'object' ? parsed.projects : {},
        byKind: parsed.byKind && typeof parsed.byKind === 'object' ? parsed.byKind : {},
      };
    }
  } catch {
    // Fresh stats
  }
  return { total: 0, sessions: {}, projects: {}, byKind: {} };
}

// Safe bounded stdin JSON reader capped at 4 MiB; never hangs on open pipes.
function readInput(timeoutMs = 1000) {
  return new Promise((resolve) => {
    const chunks = [];
    let totalBytes = 0;
    let done = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', finish);
      process.stdin.removeListener('error', finish);
    };

    const finish = () => {
      if (done) return;
      done = true;
      cleanup();
      const raw = Buffer.concat(chunks, totalBytes).toString('utf8').replace(/^\uFEFF/, '');
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve({});
      }
    };

    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      const remaining = MAX_INPUT - totalBytes;
      if (remaining > 0) {
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        totalBytes += slice.length;
      }
      if (totalBytes >= MAX_INPUT) finish();
    };

    process.stdin.on('data', onData);
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    timer = setTimeout(finish, timeoutMs);
    timer.unref();
  });
}

function emitContext(event, text) {
  if (!text) return;
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event,
        additionalContext: text,
      },
    })
  );
}

function emitDeny(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: reason,
      },
    })
  );
}

const SKILL_PATH = path.join(__dirname, '..', 'skills', 'measureup', 'SKILL.md');
const AGENTS_PATH = path.join(__dirname, '..', 'AGENTS.md');
const FALLBACK_PITCH =
  'Clean event instrumentation, statistically honest experiments, and margin-positive LLM/cloud unit economics that kill vanity metrics and prove Verified Value.';

// Load skills/measureup/SKILL.md body directly (stripping YAML frontmatter) so hooks and skills never drift.
function rules(level = DEFAULT_LEVEL, persona = DEFAULT_PERSONA) {
  const normalizedLevel = normalizeLevel(level) || DEFAULT_LEVEL;
  const normalizedPersona = normalizePersona(persona) || DEFAULT_PERSONA;
  let body = '';
  for (const candidate of [SKILL_PATH, AGENTS_PATH]) {
    try {
      const raw = fs.readFileSync(candidate, 'utf8');
      body = raw.replace(/^---[\s\S]*?---\s*/, '').trim();
      if (body) break;
    } catch {
      // Try next fallback
    }
  }
  if (!body) {
    body = FALLBACK_PITCH;
  }
  const label = personaLabel(normalizedPersona);
  return (
    `MEASUREUP MODE ACTIVE (${label}), level: ${normalizedLevel}. ` +
    'Switch with /measureup, /delta, /dana, /dave, $measureup, or @measureup, then lite, full, paranoid, or off.\n\n' +
    body
  );
}

function normalizeToolingMode(value) {
  if (value === undefined || value === null || value === '') return null;
  const v = String(value).trim().toLowerCase();
  if (v === 'true' || v === 'on' || v === '1' || v === 'yes') return 'enabled';
  if (v === 'false' || v === 'off' || v === '0' || v === 'no') return 'disabled';
  return VALID_TOOLING_MODES.has(v) ? v : null;
}

function sanitizePromptPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || TOOLING_CONTROL_RE.test(trimmed)) return null;
  return trimmed;
}

function findExecutableOnPath(binName, env = process.env) {
  if (typeof binName !== 'string' || !SAFE_BIN_NAME_RE.test(binName)) return null;
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const pathVar = effectiveEnv.PATH || effectiveEnv.Path || '';
  if (!pathVar) return null;
  const dirs = String(pathVar).split(path.delimiter).filter(Boolean);
  const exts =
    process.platform === 'win32'
      ? String(effectiveEnv.PATHEXT || '.EXE;.CMD;.BAT')
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate =
        process.platform === 'win32' && ext && !binName.toLowerCase().endsWith(ext.toLowerCase())
          ? path.join(dir, `${binName}${ext}`)
          : path.join(dir, binName);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') {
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

function readCrewRegistryTooling(env = process.env) {
  try {
    const regPath = path.join(crewConfigDir(env), 'registry.json');
    const st = fs.lstatSync(regPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_CREW_REGISTRY_BYTES) {
      return {};
    }
    const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    const execModel = parsed && typeof parsed === 'object' ? parsed.executiveModel : null;
    if (!execModel || typeof execModel !== 'object') return {};
    const ti =
      execModel.toolingIntegration && typeof execModel.toolingIntegration === 'object'
        ? execModel.toolingIntegration
        : {};
    return {
      sloptimize: normalizeToolingMode(ti.sloptimize),
      graphNavigation: normalizeToolingMode(ti.graphNavigation),
      sloptimizePromptPath: sanitizePromptPath(ti.sloptimizePromptPath || execModel.sloptimizePromptPath),
      graphNavigationPromptPath: sanitizePromptPath(
        ti.graphNavigationPromptPath || execModel.graphNavigationPromptPath
      ),
    };
  } catch {
    return {};
  }
}

function resolveToolingState(cwd = process.cwd(), env = process.env) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const cfg = readConfig(effectiveEnv);
  const cfgTooling = cfg && typeof cfg.tooling === 'object' && cfg.tooling ? cfg.tooling : {};
  const crewReg = readCrewRegistryTooling(effectiveEnv);

  const stDisabledEnv =
    effectiveEnv.ST_DISABLED === '1' ||
    String(effectiveEnv.ST_DISABLED || '').trim().toLowerCase() === 'true' ||
    effectiveEnv.CREW_SLOPTIMIZE_ENABLED === '0';
  const graphDisabledEnv = effectiveEnv.CREW_GRAPH_NAVIGATION_ENABLED === '0';

  const sloptimizeMode =
    normalizeToolingMode(effectiveEnv.CREW_SLOPTIMIZE_MODE) ||
    normalizeToolingMode(cfgTooling.sloptimize) ||
    crewReg.sloptimize ||
    'auto';

  const graphNavigationMode =
    normalizeToolingMode(effectiveEnv.CREW_GRAPH_NAVIGATION_MODE) ||
    normalizeToolingMode(cfgTooling.graphNavigation) ||
    crewReg.graphNavigation ||
    'auto';

  const stBin = findExecutableOnPath('st', effectiveEnv);
  const rustygraphifyBin = findExecutableOnPath('rustygraphify', effectiveEnv);
  const hasLocalGraph = Boolean(cwd && fs.existsSync(path.join(cwd, 'rustygraphify-out', 'graph.json')));
  const hasSlopServer = Boolean(
    (effectiveEnv.SLOP_SERVER_URL && String(effectiveEnv.SLOP_SERVER_URL).trim()) ||
      (cwd && fs.existsSync(path.join(cwd, '.sloptimize')))
  );

  let sloptimizeActive = false;
  let sloptimizeReason = 'st-absent';
  if (stDisabledEnv) {
    sloptimizeReason = 'ST_DISABLED=1';
  } else if (sloptimizeMode === 'disabled') {
    sloptimizeReason = 'disabled';
  } else if (stBin) {
    sloptimizeActive = true;
    sloptimizeReason = 'active';
  }

  let graphNavigationActive = false;
  let graphNavigationReason = 'repo-unconfigured';
  if (graphDisabledEnv || graphNavigationMode === 'disabled') {
    graphNavigationReason = 'disabled';
  } else if (!stBin && !rustygraphifyBin) {
    graphNavigationReason = 'tools-absent';
  } else if (hasLocalGraph || hasSlopServer) {
    graphNavigationActive = true;
    graphNavigationReason = hasLocalGraph ? 'graph-local' : 'server-configured';
  }

  const sloptimizePromptPath = sloptimizeActive
    ? sanitizePromptPath(effectiveEnv.CREW_SLOPTIMIZE_PROMPT) ||
      sanitizePromptPath(cfgTooling.sloptimizePromptPath) ||
      crewReg.sloptimizePromptPath ||
      null
    : null;

  const graphNavigationPromptPath = graphNavigationActive
    ? sanitizePromptPath(effectiveEnv.CREW_GRAPH_NAVIGATION_PROMPT) ||
      sanitizePromptPath(cfgTooling.graphNavigationPromptPath) ||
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

module.exports = {
  LEVELS,
  DEFAULT_LEVEL,
  PERSONAS,
  DEFAULT_PERSONA,
  MAX_INPUT,
  VALID_TOOLING_MODES,
  normalizeLevel,
  normalizePersona,
  normalizeToolingMode,
  personaLabel,
  homeDir,
  configBase,
  crewConfigDir,
  claudeDir,
  telemetryDir,
  configPath,
  readConfig,
  findExecutableOnPath,
  readCrewRegistryTooling,
  resolveToolingState,
  formatToolingDirective,
  defaultLevel,
  defaultPersona,
  stateDir,
  statePath,
  personaStatePath,
  writeAtomic,
  readLevel,
  writeLevel,
  readPersona,
  writePersona,
  guardStatsPath,
  recordGuardBlock,
  readGuardStats,
  readInput,
  emitContext,
  emitDeny,
  rules,
  CREW_PIPELINE_ORDER,
  CORE_PERSONA_PRIORITIES,
  CORE_PERSONA_IDS,
  CREW_STORE_FILES,
  NON_CORE_MIN_PRIORITY,
  MAX_DESCRIPTOR_BYTES,
  PERSONA_ID_RE,
  validatePersonaDescriptor,
  loadRegisteredPersonas,
  getDynamicPersonaRegistry,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
};
