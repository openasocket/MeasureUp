'use strict';
// Dynamic Self-Describing Crew Universe Ensemble Coexistence Helper (§4.5) for MeasureUp (Delta Dana / Delta Dave).
// Discovers sibling Crew personas dynamically from $CREW_CONFIG_DIR/registry/personas/*.json (merged with the
// built-in 13-persona fallback map) plus harness & workspace store detection so:
//   1. Solo (or CREW_SOLO_PERSONA=measureup): MeasureUp emits its exact solo rules and footer unchanged.
//   2. Multi-Peer Ensemble (2+ Crew personas, ANY N): MeasureUp sorts peers deterministically by
//      (pipelinePriority ASC, id ASC), enforces anti-hijack invariants on load, adapts its reply-footer
//      mandate to domain-routed mode, and emits the shared Crew Ensemble banner only when elected Leader.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isPlainObject,
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  readJsonObjectBounded,
} = require('../lib/fs-safe');

const MAX_SETTINGS_BYTES = 1024 * 1024;

const SUPPORTED_ENSEMBLE_HARNESSES = [
  'claude',
  'codex',
  'copilot',
  'grok',
  'antigravity',
  'gemini',
  'pi',
  'opencode',
  'cursor',
];

const HARNESS_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  'openai-codex': 'codex',
  grok: 'grok',
  'grok-cli': 'grok',
  antigravity: 'antigravity',
  agy: 'antigravity',
  'antigravity-cli': 'antigravity',
  cursor: 'cursor',
  'cursor-agent': 'cursor',
  copilot: 'copilot',
  'github-copilot': 'copilot',
  gemini: 'gemini',
  'gemini-cli': 'gemini',
  pi: 'pi',
  omp: 'pi',
  'oh-my-pi': 'pi',
  opencode: 'opencode',
  kilo: 'opencode',
  kilocode: 'opencode',
  crew: 'crew',
  'crew-app': 'crew',
});

/**
 * Layer 2 (<1 ms) runtime harness detection. Zero filesystem reads, zero child processes.
 * Precedence:
 *   1. CREW_HARNESS explicit override
 *   2. Active harness runtime environment variables
 *   3. null (standalone / unknown)
 */
function detectHarness(env = process.env) {
  const safe = env && typeof env === 'object' ? env : {};
  const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;
  if (nonEmpty(safe.CREW_HARNESS)) {
    const key = String(safe.CREW_HARNESS).trim().toLowerCase().replace(/[_\s]+/g, '-');
    return HARNESS_ALIASES[key] || (SUPPORTED_ENSEMBLE_HARNESSES.includes(key) ? key : key);
  }
  if (nonEmpty(safe.CLAUDE_PLUGIN_ROOT) || nonEmpty(safe.CLAUDECODE) || nonEmpty(safe.CLAUDE_CODE_ENTRYPOINT)) {
    return 'claude';
  }
  if (nonEmpty(safe.CODEX_THREAD_ID) || nonEmpty(safe.CODEX_SANDBOX) || nonEmpty(safe.CODEX_CI)) {
    return 'codex';
  }
  if (nonEmpty(safe.GROK_SESSION_ID) || nonEmpty(safe.GROK_WORKSPACE_ROOT) || nonEmpty(safe.GROK_HOOK_EVENT)) {
    return 'grok';
  }
  if (nonEmpty(safe.ANTIGRAVITY_CLI) || nonEmpty(safe.ANTIGRAVITY_AGENT) || nonEmpty(safe.AGY_SESSION_ID)) {
    return 'antigravity';
  }
  if (nonEmpty(safe.CURSOR_PLUGIN_ROOT) || nonEmpty(safe.CURSOR_TRACE_ID)) {
    return 'cursor';
  }
  if (nonEmpty(safe.COPILOT_CLI) || nonEmpty(safe.GITHUB_COPILOT_CLI)) {
    return 'copilot';
  }
  if (nonEmpty(safe.GEMINI_CLI) || nonEmpty(safe.GEMINI_EXTENSION_ROOT)) {
    return 'gemini';
  }
  if (nonEmpty(safe.PI_CODING_AGENT_DIR) || nonEmpty(safe.OMP_SESSION_ID)) {
    return 'pi';
  }
  if (nonEmpty(safe.OPENCODE_SESSION_ID) || nonEmpty(safe.KILO_SESSION_ID)) {
    return 'opencode';
  }
  if (nonEmpty(safe.CREW_APP) || nonEmpty(safe.CREW_RUN_ID)) {
    return 'crew';
  }
  return null;
}

function safeHasPrefixEntry(dir, prefix) {
  try {
    if (!fs.existsSync(dir)) return false;
    return fs.readdirSync(dir).some((entry) => {
      const lower = String(entry).toLowerCase();
      return lower === prefix || lower.startsWith(`${prefix}-`) || lower.startsWith(`${prefix}.`);
    });
  } catch {
    return false;
  }
}

const CREW_PIPELINE_ORDER = [
  'headhoncho',
  'rainmaker',
  'propellerhead',
  'neckbeard',
  'hipster',
  'edgelord',
  'infrasmith',
  'storyteller',
  'cloutchaser',
  'userchamp',
  'redline',
  'measureup',
  'dealmaker',
];

const CORE_PERSONA_PRIORITIES = Object.freeze({
  headhoncho: 10,
  rainmaker: 20,
  propellerhead: 30,
  neckbeard: 40,
  hipster: 50,
  edgelord: 60,
  infrasmith: 70,
  storyteller: 80,
  cloutchaser: 90,
  userchamp: 100,
  redline: 110,
  measureup: 120,
  dealmaker: 130,
});

const CORE_PERSONA_IDS = new Set(CREW_PIPELINE_ORDER);

const CREW_STORE_FILES = {
  headhoncho: '.headhoncho.json',
  rainmaker: '.rainmaker.json',
  propellerhead: '.propellerhead.json',
  neckbeard: '.neckbeard.json',
  hipster: '.hipster.json',
  edgelord: '.edgelord.json',
  infrasmith: '.infrasmith.json',
  storyteller: '.storyteller.json',
  cloutchaser: '.cloutchaser.json',
  userchamp: '.userchamp.json',
  redline: '.redline.json',
  measureup: '.measureup.json',
  dealmaker: '.dealmaker.json',
};

const NON_CORE_MIN_PRIORITY = 200;
const MAX_DESCRIPTOR_BYTES = 32768;
const PERSONA_ID_RE = /^[a-z][a-z0-9-]{1,47}$/;
const RESERVED_PERSONA_IDS = new Set(['crew', 'ai-audit']);
const FORBIDDEN_STORE_FILES = new Set(['.crew.json', '.ai-audit', '.rainmaker-inbox.jsonl']);

// Built dynamically so zero literal local-home path substrings exist in tracked source files.
const LOCAL_POSIX_ROOTS = ['Users', 'home', 'private', 'var/folders', 'root', 'Volumes', 'etc', 'tmp'];
const DESCRIPTOR_FORBIDDEN_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY-----/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/,
  /\bnpm_[A-Za-z0-9]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\bhttps?:\/\/[^\s"'<>]+/i,
  new RegExp(
    `(?:^|[\\s"'(=:,\\[])\\/{1,3}(?:${LOCAL_POSIX_ROOTS.map((p) => p.replace('/', '\\/')).join('|')})\\/[^\\s"'<>),\\]]+` +
      `|(?:^|[\\s"'(=:,\\[])~(?:[A-Za-z0-9._-]{1,64})?\\/[^\\s"'<>),\\]]+` +
      `|(?:\\\\\\\\\\?\\\\|//\\?/)?(?<![A-Za-z0-9_])[A-Za-z]:(?:\\\\{1,3}|/)[^\\s"'<>),\\]]+`,
    'i'
  ),
];

function getHomeDir(env = process.env) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  return effectiveEnv.HOME || effectiveEnv.USERPROFILE || os.homedir();
}

function resolveCrewConfigDir(env = process.env) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const raw = typeof effectiveEnv.CREW_CONFIG_DIR === 'string' ? effectiveEnv.CREW_CONFIG_DIR.trim() : '';
  if (raw) return path.resolve(raw);
  return path.join(getHomeDir(effectiveEnv), '.config', 'crew');
}

function decodeBasicEscapes(text) {
  return String(text || '')
    .replace(/\\u([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\x([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, '/');
}

function hasForbiddenDescriptorContent(rawText) {
  const raw = String(rawText || '');
  if (!raw) return false;
  const views = [raw];
  const nfkc = raw.normalize('NFKC');
  if (nfkc !== raw) views.push(nfkc);
  const unescaped = decodeBasicEscapes(nfkc).normalize('NFKC');
  if (unescaped !== nfkc) views.push(unescaped);

  for (const view of views) {
    for (const re of DESCRIPTOR_FORBIDDEN_PATTERNS) {
      if (re.test(view)) return true;
    }
  }
  return false;
}

function comparePersonas(a, b) {
  if (a.pipelinePriority !== b.pipelinePriority) {
    return a.pipelinePriority - b.pipelinePriority;
  }
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/**
 * Validates and normalizes a §4.5 persona descriptor against ALL anti-hijack invariants:
 *   - Plain object, schemaVersion === 1 (when present)
 *   - Valid id matching ^[a-z][a-z0-9-]{1,47}$ and not reserved (crew / ai-audit)
 *   - Exact storeFile === "." + id + ".json" (forbids .crew.json / .ai-audit spoofing)
 *   - Finite numeric pipelinePriority
 *   - Zero secrets, URLs, or local filesystem paths
 *   - Clamps non-core / unsigned descriptors (kind !== "universal" or id not in official 13 core IDs)
 *     whose pipelinePriority < 200 to 200; official core personas cannot escalate above their
 *     locked canonical priority band.
 */
function validatePersonaDescriptor(parsed, rawText = '') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) {
    return null;
  }

  const id = parsed.id;
  if (typeof id !== 'string' || !PERSONA_ID_RE.test(id) || RESERVED_PERSONA_IDS.has(id)) {
    return null;
  }

  const expectedStore = `.${id}.json`;
  if (
    typeof parsed.storeFile !== 'string' ||
    parsed.storeFile !== expectedStore ||
    FORBIDDEN_STORE_FILES.has(parsed.storeFile)
  ) {
    return null;
  }

  const rawPriority = parsed.pipelinePriority;
  if (typeof rawPriority !== 'number' || !Number.isFinite(rawPriority)) {
    return null;
  }

  if (parsed.kind !== undefined && typeof parsed.kind !== 'string') {
    return null;
  }
  const kind = typeof parsed.kind === 'string' && parsed.kind.trim()
    ? parsed.kind.trim().toLowerCase()
    : 'domaincraft';

  const textToInspect = typeof rawText === 'string' && rawText.length > 0 ? rawText : JSON.stringify(parsed);
  if (Buffer.byteLength(textToInspect, 'utf8') > MAX_DESCRIPTOR_BYTES) {
    return null;
  }
  if (hasForbiddenDescriptorContent(textToInspect)) {
    return null;
  }

  const isOfficialCore = kind === 'universal' && CORE_PERSONA_IDS.has(id);
  const intPriority = Math.trunc(rawPriority);
  const pipelinePriority = isOfficialCore
    ? Math.max(CORE_PERSONA_PRIORITIES[id], intPriority)
    : Math.max(NON_CORE_MIN_PRIORITY, intPriority);

  return {
    schemaVersion: 1,
    id,
    handle: typeof parsed.handle === 'string' && parsed.handle.trim() ? parsed.handle.trim() : id,
    version: typeof parsed.version === 'string' ? parsed.version.trim() : '',
    kind,
    squad: typeof parsed.squad === 'string' ? parsed.squad.trim() : '',
    pipelinePriority,
    storeFile: expectedStore,
    wireEnvelope: typeof parsed.wireEnvelope === 'string' ? parsed.wireEnvelope.trim() : '',
    themePosture: typeof parsed.themePosture === 'string' ? parsed.themePosture.trim() : '',
    gates: Array.isArray(parsed.gates) ? parsed.gates.filter((g) => typeof g === 'string') : [],
    pushbackDomain: typeof parsed.pushbackDomain === 'string' ? parsed.pushbackDomain.trim() : '',
    skills: Array.isArray(parsed.skills) ? parsed.skills.filter((s) => typeof s === 'string') : [],
    memoryNamespace:
      typeof parsed.memoryNamespace === 'string' ? parsed.memoryNamespace.trim() : `memory/agents/${id}`,
    enclaveAware: Boolean(parsed.enclaveAware),
    isCore: isOfficialCore,
    priorityClamped: pipelinePriority !== intPriority,
    registered: true,
  };
}

function readRegularDescriptorNoFollow(filePath) {
  try {
    const raw = readRegularFileBounded(filePath, MAX_DESCRIPTOR_BYTES, 'persona descriptor');
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Loads all valid, anti-hijack-verified *.json descriptors from $CREW_CONFIG_DIR/registry/personas/.
 */
function loadRegisteredPersonas(env = process.env) {
  const registered = new Map();
  const crewDir = resolveCrewConfigDir(env);
  const registryDir = path.join(crewDir, 'registry');
  const personasDir = path.join(registryDir, 'personas');

  try {
    const regStat = fs.lstatSync(registryDir);
    if (regStat.isSymbolicLink() || !regStat.isDirectory()) return registered;
    const perStat = fs.lstatSync(personasDir);
    if (perStat.isSymbolicLink() || !perStat.isDirectory()) return registered;
  } catch {
    return registered;
  }

  let entries;
  try {
    entries = fs.readdirSync(personasDir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return registered;
  }

  const matchedExactName = new Set();
  for (const name of entries) {
    const filePath = path.join(personasDir, name);
    const rawText = readRegularDescriptorNoFollow(filePath);
    if (!rawText) continue;

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      continue;
    }

    const descriptor = validatePersonaDescriptor(parsed, rawText);
    if (!descriptor) continue;

    const isExactFile = name === `${descriptor.id}.json`;
    if (!registered.has(descriptor.id) || (isExactFile && !matchedExactName.has(descriptor.id))) {
      registered.set(descriptor.id, descriptor);
      if (isExactFile) matchedExactName.add(descriptor.id);
    }
  }

  return registered;
}

/**
 * Merges valid $CREW_CONFIG_DIR/registry/personas/*.json descriptors with the built-in 13-persona
 * fallback map (headhoncho:10 .. dealmaker:130) and sorts deterministically by (pipelinePriority ASC, id ASC).
 */
function getDynamicPersonaRegistry(env = process.env) {
  const peersById = {};

  for (const id of CREW_PIPELINE_ORDER) {
    peersById[id] = {
      schemaVersion: 1,
      id,
      handle: id,
      version: '',
      kind: 'universal',
      squad: '',
      pipelinePriority: CORE_PERSONA_PRIORITIES[id],
      storeFile: CREW_STORE_FILES[id],
      wireEnvelope: '',
      themePosture: '',
      gates: [],
      pushbackDomain: '',
      skills: [],
      memoryNamespace: `memory/agents/${id}`,
      enclaveAware: true,
      isCore: true,
      priorityClamped: false,
      registered: false,
    };
  }

  const registered = loadRegisteredPersonas(env);
  const registeredIds = [];
  for (const [id, desc] of registered.entries()) {
    peersById[id] = desc;
    registeredIds.push(id);
  }

  const peerList = Object.values(peersById).sort(comparePersonas);
  const peerOrder = peerList.map((p) => p.id);
  const storeFiles = {};
  for (const p of peerList) {
    storeFiles[p.id] = p.storeFile;
  }

  return {
    peersById,
    peerList,
    peerOrder,
    storeFiles,
    registeredIds: peerOrder.filter((id) => registered.has(id)),
  };
}

/**
 * Dynamically collects every OTHER registered persona's storeFile from $CREW_CONFIG_DIR/registry/personas/*.json
 * merged with the built-in 13-persona fallback map.
 */
function getSiblingStoreFiles(selfId = 'measureup', env = process.env) {
  const normalizedSelf = String(selfId || 'measureup').toLowerCase().trim();
  const selfStore = `.${normalizedSelf}.json`;
  const { peerList } = getDynamicPersonaRegistry(env);
  const stores = [];
  const seen = new Set();
  for (const peer of peerList) {
    if (peer.id === normalizedSelf || peer.storeFile === selfStore) continue;
    if (!seen.has(peer.storeFile)) {
      seen.add(peer.storeFile);
      stores.push(peer.storeFile);
    }
  }
  return stores;
}

function isSafeNonSymlinkDir(dirPath) {
  try {
    assertNoAncestorSymlinks(dirPath, 'claude plugin path');
    const st = assertNotSymlinkIfExists(dirPath, 'claude plugin path');
    return Boolean(st && st.isDirectory());
  } catch {
    return false;
  }
}

function resolveClaudeSearchRoots(env = process.env, homeOverride = null) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const home = homeOverride || getHomeDir(safeEnv);
  const defaultRoot = path.resolve(path.join(home, '.claude'));
  const explicit =
    typeof safeEnv.CLAUDE_CONFIG_DIR === 'string' && safeEnv.CLAUDE_CONFIG_DIR.trim()
      ? path.resolve(safeEnv.CLAUDE_CONFIG_DIR.trim())
      : '';
  const activeRoot = explicit || defaultRoot;
  return activeRoot !== defaultRoot ? [activeRoot, defaultRoot] : [defaultRoot];
}

function detectCrewEnsemble(selfId = 'measureup', cwd = process.cwd(), env = process.env) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  const normalizedSelf = String(selfId || 'measureup').toLowerCase().trim();
  const registry = getDynamicPersonaRegistry(effectiveEnv);

  if (
    effectiveEnv.CREW_SOLO_PERSONA &&
    String(effectiveEnv.CREW_SOLO_PERSONA).toLowerCase().trim() === normalizedSelf
  ) {
    const selfDesc = registry.peersById[normalizedSelf];
    return {
      selfId: normalizedSelf,
      installedPeers: [normalizedSelf],
      peerOrder: registry.peerOrder,
      peers: selfDesc ? [selfDesc] : [],
      peersById: registry.peersById,
      registeredPeers: registry.registeredIds,
      isEnsemble: false,
      isEnsembleLeader: true,
      leaderId: normalizedSelf,
    };
  }

  const home = getHomeDir(effectiveEnv);
  const claudeRoots = resolveClaudeSearchRoots(effectiveEnv, home);
  const codexRoot = effectiveEnv.CODEX_HOME || path.join(home, '.codex');
  const copilotRoot = path.join(home, '.copilot');
  const grokRoot = path.join(home, '.grok');
  const piExtDir = path.join(home, '.pi', 'agent', 'extensions');
  const piSkillsDir = path.join(home, '.pi', 'agent', 'skills');
  const ompExtDir = path.join(home, '.omp', 'agent', 'extensions');
  const xdgConfig = effectiveEnv.XDG_CONFIG_HOME || path.join(home, '.config');
  const openCodeXdgPlugins = path.join(xdgConfig, 'opencode', 'plugins');
  const openCodeConfigPlugins = path.join(home, '.config', 'opencode', 'plugins');
  const openCodeDotPlugins = path.join(home, '.opencode', 'plugins');
  const cursorBase = effectiveEnv.CURSOR_CONFIG_DIR
    ? path.resolve(String(effectiveEnv.CURSOR_CONFIG_DIR))
    : path.join(home, '.cursor');
  const detected = new Set();

  if (registry.peersById[normalizedSelf] || PERSONA_ID_RE.test(normalizedSelf)) {
    detected.add(normalizedSelf);
  }

  // Every valid persona present in the drop-in presence registry is installed/active.
  for (const regId of registry.registeredIds) {
    detected.add(regId);
  }

  // Layer 2 (<1 ms) harness scoping: when running inside a known harness, scan ONLY that
  // harness's config/plugin dir (+ current workspace stores) instead of stat'ing all harnesses.
  // If CREW_HARNESS is not explicitly forced and the ambient harness root doesn't exist in this
  // HOME (e.g., running cross-harness tests from inside an Antigravity/Claude shell), fall back.
  const activeHarness = detectHarness(effectiveEnv);
  const explicitOverride = Boolean(
    effectiveEnv && effectiveEnv.CREW_HARNESS && String(effectiveEnv.CREW_HARNESS).trim()
  );
  const harnessRootExists = (h) => {
    switch (h) {
      case 'claude': return claudeRoots.some((r) => isSafeNonSymlinkDir(r));
      case 'codex': return fs.existsSync(codexRoot);
      case 'copilot': return fs.existsSync(copilotRoot);
      case 'grok': return fs.existsSync(grokRoot);
      case 'antigravity': return fs.existsSync(path.join(home, '.gemini', 'config', 'plugins'));
      case 'gemini': return fs.existsSync(path.join(home, '.gemini', 'extensions'));
      case 'pi': return fs.existsSync(path.join(home, '.pi')) || fs.existsSync(path.join(home, '.omp'));
      case 'opencode':
        return (
          fs.existsSync(openCodeXdgPlugins) ||
          fs.existsSync(openCodeConfigPlugins) ||
          fs.existsSync(openCodeDotPlugins)
        );
      case 'cursor': return fs.existsSync(cursorBase);
      default: return false;
    }
  };
  const scopedHarness =
    activeHarness &&
    SUPPORTED_ENSEMBLE_HARNESSES.includes(activeHarness) &&
    (explicitOverride || harnessRootExists(activeHarness))
      ? activeHarness
      : null;
  const shouldScan = (h) => !scopedHarness || scopedHarness === h;

  const claudeEnabledByRoot = [];
  if (shouldScan('claude')) {
    for (const cRoot of claudeRoots) {
      let enabledMap = null;
      if (isSafeNonSymlinkDir(cRoot)) {
        const claudeSettingsPath = path.join(cRoot, 'settings.json');
        if (fs.existsSync(claudeSettingsPath)) {
          try {
            const settings = readJsonObjectBounded(claudeSettingsPath, MAX_SETTINGS_BYTES, 'claude settings.json');
            if (isPlainObject(settings.enabledPlugins)) {
              enabledMap = settings.enabledPlugins;
            }
          } catch {
            // Ignore malformed or symlinked settings.json
          }
        }
      }
      claudeEnabledByRoot.push(enabledMap);
    }
  }

  let grokEntries = null;
  if (shouldScan('grok')) {
    const grokInstalledDir = path.join(grokRoot, 'installed-plugins');
    if (fs.existsSync(grokInstalledDir)) {
      try {
        grokEntries = fs.readdirSync(grokInstalledDir).map((entry) => entry.toLowerCase());
      } catch {
        grokEntries = [];
      }
    }
  }

  for (const id of registry.peerOrder) {
    if (detected.has(id)) continue;
    // Claude Code (active CLAUDE_CONFIG_DIR first, safe read-only fallback to ~/.claude)
    if (shouldScan('claude')) {
      const primaryEnabled = claudeEnabledByRoot[0];
      if (!(primaryEnabled && primaryEnabled[`${id}@${id}`] === false)) {
        let foundInClaude = false;
        for (let rIdx = 0; rIdx < claudeRoots.length; rIdx += 1) {
          const cRoot = claudeRoots[rIdx];
          if (!isSafeNonSymlinkDir(cRoot)) continue;
          const cEnabled = claudeEnabledByRoot[rIdx];
          if (cEnabled && cEnabled[`${id}@${id}`] === true) {
            foundInClaude = true;
            break;
          }
          if (cEnabled && cEnabled[`${id}@${id}`] === false) {
            continue;
          }
          if (
            isSafeNonSymlinkDir(path.join(cRoot, 'plugins', 'marketplaces', id)) ||
            isSafeNonSymlinkDir(path.join(cRoot, 'plugins', 'cache', id))
          ) {
            foundInClaude = true;
            break;
          }
        }
        if (foundInClaude) {
          detected.add(id);
          continue;
        }
      }
    }
    // OpenAI Codex
    if (shouldScan('codex') && fs.existsSync(path.join(codexRoot, 'plugins', 'cache', id))) {
      detected.add(id);
      continue;
    }
    // GitHub Copilot CLI
    if (
      shouldScan('copilot') &&
      (fs.existsSync(path.join(copilotRoot, 'plugins', id)) ||
        fs.existsSync(path.join(copilotRoot, 'skills', id)) ||
        fs.existsSync(path.join(copilotRoot, 'agents', `${id}.md`)) ||
        fs.existsSync(path.join(copilotRoot, 'agents', `${id}.agent.md`)) ||
        safeHasPrefixEntry(path.join(copilotRoot, 'installed-plugins'), id))
    ) {
      detected.add(id);
      continue;
    }
    // Antigravity
    if (shouldScan('antigravity') && fs.existsSync(path.join(home, '.gemini', 'config', 'plugins', id))) {
      detected.add(id);
      continue;
    }
    // Gemini CLI
    if (shouldScan('gemini') && fs.existsSync(path.join(home, '.gemini', 'extensions', id))) {
      detected.add(id);
      continue;
    }
    // Grok CLI
    if (
      shouldScan('grok') &&
      ((grokEntries && grokEntries.some((entry) => entry === id || entry.startsWith(`${id}-`))) ||
        fs.existsSync(path.join(grokRoot, 'plugins', id)))
    ) {
      detected.add(id);
      continue;
    }
    // Pi Coding Agent
    if (
      shouldScan('pi') &&
      (fs.existsSync(path.join(piExtDir, id)) ||
        fs.existsSync(path.join(piExtDir, `${id}.ts`)) ||
        fs.existsSync(path.join(piExtDir, `${id}.js`)) ||
        fs.existsSync(path.join(piExtDir, `${id}.mjs`)) ||
        fs.existsSync(path.join(piSkillsDir, id)) ||
        fs.existsSync(path.join(ompExtDir, id)))
    ) {
      detected.add(id);
      continue;
    }
    // OpenCode
    if (
      shouldScan('opencode') &&
      (fs.existsSync(path.join(openCodeXdgPlugins, `${id}.mjs`)) ||
        fs.existsSync(path.join(openCodeConfigPlugins, `${id}.mjs`)) ||
        fs.existsSync(path.join(openCodeConfigPlugins, `${id}.js`)) ||
        fs.existsSync(path.join(openCodeConfigPlugins, `${id}.ts`)) ||
        fs.existsSync(path.join(openCodeConfigPlugins, id)) ||
        fs.existsSync(path.join(openCodeDotPlugins, `${id}.mjs`)) ||
        fs.existsSync(path.join(openCodeDotPlugins, `${id}.js`)) ||
        fs.existsSync(path.join(openCodeDotPlugins, `${id}.ts`)) ||
        fs.existsSync(path.join(openCodeDotPlugins, id)))
    ) {
      detected.add(id);
      continue;
    }
    // Cursor IDE / CLI (.cursor/plugins/<id> & .cursor/skills/<id>)
    if (
      shouldScan('cursor') &&
      (fs.existsSync(path.join(cursorBase, 'plugins', id)) ||
        fs.existsSync(path.join(cursorBase, 'skills', id)))
    ) {
      detected.add(id);
      continue;
    }
    // Repo workspace stores (dynamic `.<id>.json`)
    const storeFile = registry.storeFiles[id];
    if (cwd && storeFile && fs.existsSync(path.join(cwd, storeFile))) {
      detected.add(id);
    }
  }

  const installedDescriptors = registry.peerList.filter((p) => detected.has(p.id));
  if (detected.has(normalizedSelf) && !registry.peersById[normalizedSelf]) {
    installedDescriptors.push({
      id: normalizedSelf,
      handle: normalizedSelf,
      kind: 'domaincraft',
      pipelinePriority: NON_CORE_MIN_PRIORITY,
      storeFile: `.${normalizedSelf}.json`,
      registered: false,
    });
    installedDescriptors.sort(comparePersonas);
  }

  const installedPeers = installedDescriptors.map((p) => p.id);
  const leaderId = installedPeers[0] || normalizedSelf;
  const isEnsemble = installedPeers.length >= 2;
  const isEnsembleLeader = leaderId === normalizedSelf;

  return {
    selfId: normalizedSelf,
    installedPeers,
    peerOrder: registry.peerOrder,
    peers: installedDescriptors,
    peersById: registry.peersById,
    registeredPeers: registry.registeredIds,
    isEnsemble,
    isEnsembleLeader,
    leaderId,
  };
}

function formatEnsembleRules(rawRulesText, ensembleInfo) {
  const text = String(rawRulesText || '');
  if (!ensembleInfo || !ensembleInfo.isEnsemble) {
    return text;
  }

  const adapted = text.replace(
    /End every reply with ([^.\n]+)\./i,
    'When acting as the lead specialist for this domain (or when invoked directly via its slash command / subagent), end your reply with $1.'
  );

  if (ensembleInfo.isEnsembleLeader) {
    const hasDynamic = ensembleInfo.installedPeers.some((id) => !CORE_PERSONA_IDS.has(id));
    const bannerLabel = hasDynamic
      ? `[Crew Ensemble Active (${ensembleInfo.installedPeers.length} peers): ${ensembleInfo.installedPeers.join(' -> ')}]`
      : `[13-Persona Crew Ensemble Active: ${ensembleInfo.installedPeers.join(' -> ')}]`;
    const header =
      `${bannerLabel}\n` +
      'Multiple Crew Universe personas are installed in unison on this harness. Apply every active persona\'s 3 Gates to its domain (HeadHoncho for governance/charter, RainMaker for scope/cutline/ROI, PropellerHead for DAG decomposition & root-cause invariants, NeckBeard for Safe/Fast@Load/Done implementation, Hipster for <5s UX/DX & live-glass verification, EdgeLord for hostile red-team & chaos testing, InfraSmith for IaC/SRE/FinOps, StoryTeller for positioning/proof, CloutChaser for social/community voice, UserChamp for customer success/repro, RedLine for legal/privacy/policy readiness, MeasureUp for Instrumented-Clean/Statistically-Honest/Margin-Positive analytics & unit economics, DealMaker for ICP-Qualified/Value-Not-Spam/Pipeline-Truth sales, plus any registered DomainCraft specialists). Use the 3-line footer of the persona that owns the primary task domain rather than stacking competing footers on one reply.\n\n';
    return header + adapted;
  }

  return adapted;
}

module.exports = {
  CREW_PIPELINE_ORDER,
  CORE_PERSONA_PRIORITIES,
  CORE_PERSONA_IDS,
  CREW_STORE_FILES,
  SUPPORTED_ENSEMBLE_HARNESSES,
  NON_CORE_MIN_PRIORITY,
  MAX_DESCRIPTOR_BYTES,
  PERSONA_ID_RE,
  detectHarness,
  resolveCrewConfigDir,
  resolveClaudeSearchRoots,
  hasForbiddenDescriptorContent,
  validatePersonaDescriptor,
  loadRegisteredPersonas,
  getDynamicPersonaRegistry,
  getSiblingStoreFiles,
  detectCrewEnsemble,
  formatEnsembleRules,
};
