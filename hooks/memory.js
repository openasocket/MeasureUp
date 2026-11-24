'use strict';
// MeasureUp (Delta Dana / Delta Dave) Unified $CREW_CONFIG_DIR 3-Tier Memory & Self-Improvement Module.
// Conforms to CREW_PROTOCOL.md §3 and Crew/docs/11 §4.3:
//   - Unified root: $CREW_CONFIG_DIR (process.env.CREW_CONFIG_DIR || ~/.config/crew)
//   - Tier 1 (Agent-Local): 4 bounded buckets under memory/agents/measureup/
//       preferences.jsonl (<= 32), insights.jsonl (<= 64), learned-skills/<slug>.md (<= 16), dead-ends.jsonl (<= 64)
//   - Tier 2 (Team Shared & Enclave Isolation):
//       commercial -> memory/teams/<team-slug>/{canon-truth.json, causal-graph.jsonl}, memory/grpo-signals.jsonl
//       regulated  -> enclaves/<enclave-id>/{memory/agents/measureup/, team-memory/, grpo-signals.jsonl}
//   - Unified < 4096B LF-only JSONL record envelopes, 0o700 dirs, 0o600 files, strict path containment.
// Zero external dependencies (Node >=18 built-ins + ./lib, ./ledger).

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { configBase, writeAtomic } = require('./lib');
const {
  sanitizeText,
  sanitizeStringList,
  findSensitiveViolation,
} = require('./ledger');

const PERSONA_ID = 'measureup';
const MEMORY_BUCKETS = ['preferences', 'insights', 'learned-skills', 'dead-ends'];
const BUCKET_CAPS = {
  preferences: 32,
  insights: 64,
  'learned-skills': 16,
  'dead-ends': 64,
};
const REGULATED_ENCLAVES = new Set([
  'regulated:cmmc',
  'regulated:finsec',
  'regulated:hipaa',
]);
const VALID_ENCLAVES = new Set(['commercial', ...REGULATED_ENCLAVES]);
const MIN_INJECTION_TOKEN_BUDGET = 1500;
const DEFAULT_INJECTION_TOKEN_BUDGET = 2000;
const MAX_INJECTION_TOKEN_BUDGET = 2500;
const MAX_JSONL_BYTES = 4095; // Strictly < 4096 UTF-8 bytes including trailing LF '\n'
const PREFERENCE_PRUNE_CONFIDENCE = 0.15;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const VALID_TRUST_TIERS = new Set(['verified', 'observed', 'inferred', 'quarantined', 'untrusted']);

let idNonce = 0;

function roundTo(val, digits = 4) {
  if (!Number.isFinite(val)) return 0;
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

function clamp(val, min, max) {
  const num = Number(val);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function estimateTokens(text) {
  const str = String(text == null ? '' : text);
  if (!str) return 0;
  return Math.ceil(str.length / 4);
}

function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

function normalizeEnclave(enclave = 'commercial') {
  const raw = String(enclave || 'commercial').trim().toLowerCase();
  if (!VALID_ENCLAVES.has(raw)) {
    throw new Error(
      `Invalid memory enclave "${enclave}". Expected "commercial" or one of: ${Array.from(REGULATED_ENCLAVES).join(', ')}`
    );
  }
  return raw;
}

function validateSlug(value, label = 'slug') {
  if (typeof value !== 'string' || !SLUG_RE.test(value) || value.includes('..')) {
    throw new Error(
      `Invalid ${label} "${value}": must match ${SLUG_RE.source} with no path traversal sequences`
    );
  }
  return value;
}

function realpathDeepest(targetPath) {
  const abs = path.resolve(targetPath);
  const missing = [];
  let cur = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        try {
          const lst = fs.lstatSync(cur);
          if (lst.isSymbolicLink()) {
            throw new Error(`Symlink escape blocked (dangling symlink): ${path.basename(cur)}`);
          }
        } catch (lerr) {
          if (lerr && lerr.code !== 'ENOENT') throw lerr;
        }
        const parent = path.dirname(cur);
        if (parent === cur) return abs;
        missing.push(path.basename(cur));
        cur = parent;
      } else {
        throw err;
      }
    }
  }
}

// Strict path containment defeating ../ traversal, absolute overrides, and symlink/dangling-symlink escapes.
function canonicalizeContained(baseDir, relPath) {
  if (typeof baseDir !== 'string' || !baseDir.trim()) {
    throw new Error('canonicalizeContained requires a non-empty baseDir');
  }
  if (typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new Error('canonicalizeContained rejected invalid relPath');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Path traversal blocked: absolute relPath "${relPath}" is forbidden`);
  }

  const resolvedBase = path.resolve(baseDir);
  const lexicalTarget = path.resolve(resolvedBase, relPath);
  if (
    lexicalTarget !== resolvedBase &&
    !lexicalTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error(`Path traversal blocked: "${relPath}" escapes base directory`);
  }

  const realBase = realpathDeepest(resolvedBase);
  const realTarget = realpathDeepest(lexicalTarget);
  if (
    realTarget !== realBase &&
    !realTarget.startsWith(realBase + path.sep)
  ) {
    throw new Error(`Symlink escape blocked: "${relPath}" resolves outside base directory`);
  }

  const relCanonical = path.relative(realBase, realTarget);
  return relCanonical ? path.join(resolvedBase, relCanonical) : resolvedBase;
}

// Canonical unified $CREW_CONFIG_DIR root (defaults to ~/.config/crew).
function resolveCrewConfigDir(env = process.env) {
  const effectiveEnv = env && typeof env === 'object' ? env : process.env;
  return path.resolve(
    effectiveEnv.CREW_CONFIG_DIR || path.join(configBase(effectiveEnv), 'crew')
  );
}

// Resolves Tier 1, Tier 2, and Tier 3 paths strictly inside $CREW_CONFIG_DIR.
function resolveMemoryPaths({
  env = process.env,
  enclave = 'commercial',
  enclaveId = '',
  teamSlug = 'default',
} = {}) {
  const crewDir = resolveCrewConfigDir(env);
  const normalizedEnclave = normalizeEnclave(enclave);
  const validatedTeamSlug = validateSlug(String(teamSlug || 'default'), 'teamSlug');
  const isRegulated = REGULATED_ENCLAVES.has(normalizedEnclave);

  let enclaveSlug = '';
  let agentDir;
  let teamDir;
  let grpoSignalsFile;

  if (isRegulated) {
    const rawEnclaveSlug =
      enclaveId !== undefined && enclaveId !== null && String(enclaveId) !== ''
        ? String(enclaveId)
        : normalizedEnclave.replace(/[^a-z0-9-]+/g, '-');
    enclaveSlug = validateSlug(rawEnclaveSlug, 'enclaveId');
    agentDir = canonicalizeContained(
      crewDir,
      path.join('enclaves', enclaveSlug, 'memory', 'agents', PERSONA_ID)
    );
    teamDir = canonicalizeContained(
      crewDir,
      path.join('enclaves', enclaveSlug, 'team-memory')
    );
    grpoSignalsFile = canonicalizeContained(
      crewDir,
      path.join('enclaves', enclaveSlug, 'grpo-signals.jsonl')
    );
  } else {
    agentDir = canonicalizeContained(
      crewDir,
      path.join('memory', 'agents', PERSONA_ID)
    );
    teamDir = canonicalizeContained(
      crewDir,
      path.join('memory', 'teams', validatedTeamSlug)
    );
    grpoSignalsFile = canonicalizeContained(
      crewDir,
      path.join('memory', 'grpo-signals.jsonl')
    );
  }

  const preferencesFile = canonicalizeContained(agentDir, 'preferences.jsonl');
  const insightsFile = canonicalizeContained(agentDir, 'insights.jsonl');
  const learnedSkillsDir = canonicalizeContained(agentDir, 'learned-skills');
  const deadEndsFile = canonicalizeContained(agentDir, 'dead-ends.jsonl');
  const canonTruthFile = canonicalizeContained(teamDir, 'canon-truth.json');
  const causalGraphFile = canonicalizeContained(teamDir, 'causal-graph.jsonl');

  return {
    crewConfigDir: crewDir,
    enclave: normalizedEnclave,
    isRegulated,
    enclaveId: enclaveSlug,
    teamSlug: validatedTeamSlug,
    agentDir,
    teamDir,
    grpoSignalsFile,
    preferencesFile,
    insightsFile,
    learnedSkillsDir,
    deadEndsFile,
    canonTruthFile,
    causalGraphFile,
    buckets: {
      preferences: preferencesFile,
      insights: insightsFile,
      'learned-skills': learnedSkillsDir,
      'dead-ends': deadEndsFile,
    },
  };
}

function generateRecordId(bucket) {
  const prefixMap = {
    preferences: 'pref',
    insights: 'ins',
    'learned-skills': 'skill',
    'dead-ends': 'dead',
    'causal-graph': 'cg',
    'grpo-signals': 'grpo',
  };
  const prefix = prefixMap[bucket] || 'mem';
  idNonce = (idNonce + 1) % 100000;
  return `mu-${prefix}-${Date.now().toString(36)}-${idNonce.toString(36)}`;
}

function normalizeIso(value, fallback) {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return fallback || new Date().toISOString();
}

function computeFailureHash(domain = '', signature = '') {
  const cleanDomain = sanitizeText(String(domain || 'general'), 80);
  const cleanSig = sanitizeText(String(signature || ''), 240);
  return createHash('sha256')
    .update(`${cleanDomain}|${cleanSig}`)
    .digest('hex')
    .slice(0, 16);
}

// Canonical Crew Unified JSONL Record Envelope (CREW_PROTOCOL.md §3.1).
function buildMemoryEnvelope(fields = {}) {
  const f = fields && typeof fields === 'object' ? fields : {};
  const bucket = sanitizeText(String(f.bucket || 'insights'), 32).toLowerCase() || 'insights';
  const scope = VALID_ENCLAVES.has(String(f.scope || f.enclave || 'commercial').trim().toLowerCase())
    ? String(f.scope || f.enclave || 'commercial').trim().toLowerCase()
    : 'commercial';
  const classification = VALID_ENCLAVES.has(String(f.classification || scope).trim().toLowerCase())
    ? String(f.classification || scope).trim().toLowerCase()
    : scope;
  const rawTrust = String(f.trustTier || 'verified').trim().toLowerCase();
  const trustTier = VALID_TRUST_TIERS.has(rawTrust) ? rawTrust : 'verified';
  const nowIso = new Date().toISOString();
  const createdAtIso = normalizeIso(f.createdAtIso, nowIso);
  const lastConfirmedIso = normalizeIso(f.lastConfirmedIso, createdAtIso);
  const id =
    sanitizeText(String(f.id || ''), 64).replace(/\s+/g, '-') || generateRecordId(bucket);
  const supersedes =
    f.supersedes !== undefined && f.supersedes !== null && String(f.supersedes).trim() !== ''
      ? sanitizeText(String(f.supersedes), 64).replace(/\s+/g, '-')
      : null;

  const envelope = {
    id,
    personaId: PERSONA_ID,
    bucket,
    scope,
    trustTier,
    classification,
    confidence: roundTo(
      clamp(f.confidence !== undefined ? Number(f.confidence) : 0.85, 0, 1),
      4
    ),
    grpoScore: roundTo(
      clamp(f.grpoScore !== undefined ? Number(f.grpoScore) : 0, -5.0, 10.0),
      4
    ),
    supersedes,
    createdAtIso,
    lastConfirmedIso,
    summary: sanitizeText(String(f.summary || ''), 480),
    tags: sanitizeStringList(f.tags, 12, 48),
  };

  if (bucket === 'preferences') {
    envelope.key = sanitizeText(String(f.key || id), 64);
    envelope.value = sanitizeText(String(f.value !== undefined ? f.value : envelope.summary), 360);
    envelope.pinned = Boolean(f.pinned);
    envelope.decayDays = Math.max(
      1,
      Math.min(3650, Math.round(Number(f.decayDays) || 30))
    );
    if (!envelope.summary) {
      envelope.summary = sanitizeText(`${envelope.key}: ${envelope.value}`, 480);
    }
  } else if (bucket === 'insights') {
    envelope.domain = sanitizeText(String(f.domain || 'general'), 64);
    envelope.context = sanitizeText(String(f.context || ''), 320);
    envelope.hypothesis = sanitizeText(String(f.hypothesis || ''), 320);
    envelope.action = sanitizeText(String(f.action || ''), 320);
    envelope.verifiedOutcome = sanitizeText(String(f.verifiedOutcome || ''), 320);
    envelope.supersededBy =
      f.supersededBy !== undefined && f.supersededBy !== null && String(f.supersededBy).trim() !== ''
        ? sanitizeText(String(f.supersededBy), 64).replace(/\s+/g, '-')
        : null;
    if (f.pinned !== undefined) envelope.pinned = Boolean(f.pinned);
    if (!envelope.summary) {
      const parts = [envelope.context, envelope.action, envelope.verifiedOutcome].filter(Boolean);
      envelope.summary = sanitizeText(parts.join(' -> ') || envelope.hypothesis, 480);
    }
  } else if (bucket === 'dead-ends') {
    envelope.domain = sanitizeText(String(f.domain || 'general'), 64);
    envelope.signature = sanitizeText(String(f.signature || envelope.summary), 240);
    envelope.failureHash =
      typeof f.failureHash === 'string' && /^[a-f0-9]{16}$/.test(f.failureHash)
        ? f.failureHash
        : computeFailureHash(envelope.domain, envelope.signature);
    envelope.rootCause = sanitizeText(String(f.rootCause || ''), 320);
    envelope.avoidanceRule = sanitizeText(String(f.avoidanceRule || ''), 320);
    envelope.occurrences = Math.max(1, Math.floor(Number(f.occurrences) || 1));
    if (f.pinned !== undefined) envelope.pinned = Boolean(f.pinned);
    if (!envelope.summary) {
      envelope.summary = sanitizeText(
        `${envelope.domain}: ${envelope.signature}${envelope.avoidanceRule ? ` (${envelope.avoidanceRule})` : ''}`,
        480
      );
    }
  } else if (bucket === 'learned-skills') {
    envelope.slug = f.slug ? validateSlug(String(f.slug), 'skill slug') : '';
    envelope.pinned = Boolean(f.pinned);
  } else if (bucket === 'causal-graph') {
    envelope.sourcePersona = sanitizeText(String(f.sourcePersona || PERSONA_ID), 48).toLowerCase();
    envelope.targetPersona = sanitizeText(String(f.targetPersona || 'rainmaker'), 48).toLowerCase();
    envelope.relation = sanitizeText(String(f.relation || 'handoff'), 48);
    envelope.domain = sanitizeText(String(f.domain || 'general'), 64);
    if (f.artifactId) envelope.artifactId = sanitizeText(String(f.artifactId), 64);
    if (f.outcome) envelope.outcome = sanitizeText(String(f.outcome), 240);
  } else if (bucket === 'grpo-signals') {
    if (f.memoryId) envelope.memoryId = sanitizeText(String(f.memoryId), 64);
    if (f.memoryBucket) envelope.memoryBucket = sanitizeText(String(f.memoryBucket), 32);
    if (f.domain) envelope.domain = sanitizeText(String(f.domain), 64);
    if (Number.isFinite(Number(f.delta))) envelope.delta = roundTo(Number(f.delta), 4);
    if (f.signals && typeof f.signals === 'object' && !Array.isArray(f.signals)) {
      const cleanSignals = {};
      for (const [k, v] of Object.entries(f.signals)) {
        const cleanKey = sanitizeText(String(k), 48);
        if (!cleanKey) continue;
        if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
          cleanSignals[cleanKey] = v;
        } else if (typeof v === 'string') {
          cleanSignals[cleanKey] = sanitizeText(v, 96);
        }
      }
      envelope.signals = cleanSignals;
    }
  }

  return envelope;
}

function deepSanitizeValue(value, maxLen = 400) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return sanitizeText(value, maxLen);
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((item) => deepSanitizeValue(item, Math.min(maxLen, 160)));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const cleanKey = sanitizeText(String(k), 64);
      if (!cleanKey) continue;
      out[cleanKey] = deepSanitizeValue(v, maxLen);
    }
    return out;
  }
  return sanitizeText(String(value), maxLen);
}

// Guarantees strictly < 4096 UTF-8 bytes (<= MAX_JSONL_BYTES), LF-only '\n' (zero '\r'), and zero censorship violations.
function serializeJsonlLine(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('serializeJsonlLine requires a JSON object record');
  }
  const clone = deepSanitizeValue(record, 600);
  // Preserve valid 16-hex failureHash verbatim without re-truncating.
  if (typeof record.failureHash === 'string' && /^[a-f0-9]{16}$/.test(record.failureHash)) {
    clone.failureHash = record.failureHash;
  }

  const shrinkableFields = [
    'verifiedOutcome',
    'context',
    'hypothesis',
    'action',
    'rootCause',
    'avoidanceRule',
    'outcome',
    'value',
    'signature',
    'summary',
  ];

  let json = JSON.stringify(clone).replace(/[\r\n]+/g, ' ');
  while (Buffer.byteLength(`${json}\n`, 'utf8') > MAX_JSONL_BYTES) {
    let shrank = false;
    for (const field of shrinkableFields) {
      if (typeof clone[field] === 'string' && clone[field].length > 32) {
        clone[field] = `${clone[field].slice(0, Math.floor(clone[field].length * 0.65))}...`;
        shrank = true;
        break;
      }
    }
    if (!shrank && Array.isArray(clone.tags) && clone.tags.length > 0) {
      clone.tags.pop();
      shrank = true;
    }
    if (!shrank && clone.signals && typeof clone.signals === 'object') {
      const keys = Object.keys(clone.signals);
      if (keys.length > 0) {
        delete clone.signals[keys[keys.length - 1]];
        shrank = true;
      }
    }
    if (!shrank) break;
    json = JSON.stringify(clone).replace(/[\r\n]+/g, ' ');
  }

  const line = `${json}\n`;
  if (line.includes('\r')) {
    throw new Error('Serialized JSONL line contains forbidden carriage-return byte');
  }
  if (Buffer.byteLength(line, 'utf8') > MAX_JSONL_BYTES) {
    throw new Error(
      `Serialized JSONL line (${Buffer.byteLength(line, 'utf8')} bytes) exceeds strict < 4096B cap`
    );
  }
  // Check censorship against serialized content (excluding pure hex failureHash to prevent accidental Luhn collisions).
  const checkStr = clone.failureHash
    ? line.replace(`"failureHash":"${clone.failureHash}"`, '"failureHash":"[hash]"')
    : line;
  const violation = findSensitiveViolation(checkStr);
  if (violation) {
    throw new Error(`Memory censorship violation (${violation}) blocked before disk write`);
  }
  return line;
}

function readJsonlRecords(filePath) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const out = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out.push(parsed);
        }
      } catch {
        // Skip malformed line gracefully
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeJsonlRecords(filePath, records) {
  ensurePrivateDir(path.dirname(filePath));
  const payload = records.map((rec) => serializeJsonlLine(rec)).join('');
  writeAtomic(filePath, payload, 0o600);
}

function appendJsonlRecord(filePath, record) {
  ensurePrivateDir(path.dirname(filePath));
  const line = serializeJsonlLine(record);
  fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
  return JSON.parse(line);
}

// --- Tier 1: Preferences (confidence + anti-rut decay, <= 32 cap) ---

function applyPreferenceDecay(prefs = [], nowMs = Date.now()) {
  if (!Array.isArray(prefs)) return [];
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const kept = [];

  for (const item of prefs) {
    if (!item || typeof item !== 'object') continue;
    const copy = Object.assign({}, item);
    if (copy.pinned === true) {
      copy.confidence = roundTo(clamp(copy.confidence !== undefined ? Number(copy.confidence) : 0.85, 0, 1), 4);
      kept.push(copy);
      continue;
    }

    const baseConf = clamp(copy.confidence !== undefined ? Number(copy.confidence) : 0.85, 0, 1);
    const decayDays = Math.max(1, Number(copy.decayDays) || 30);
    const ts = Date.parse(copy.lastConfirmedIso || copy.createdAtIso || '');
    const elapsedDays = Number.isFinite(ts) ? Math.max(0, (now - ts) / 86400000) : 0;
    const decayed = roundTo(baseConf * Math.max(0, 1 - elapsedDays / decayDays), 4);

    if (decayed >= PREFERENCE_PRUNE_CONFIDENCE) {
      copy.confidence = decayed;
      kept.push(copy);
    }
  }

  return kept;
}

function readPreferences(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const raw = readJsonlRecords(paths.preferencesFile);
  return opts.skipDecay === true ? raw : applyPreferenceDecay(raw, opts.nowMs);
}

function upsertPreference(pref = {}, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const existing = applyPreferenceDecay(readJsonlRecords(paths.preferencesFile), opts.nowMs);
  const rawKey = sanitizeText(String(pref.key || pref.id || ''), 64);
  const matchIdx = existing.findIndex(
    (item) =>
      (pref.id && item.id === pref.id) ||
      (rawKey && item.key && item.key.toLowerCase() === rawKey.toLowerCase())
  );
  const prev = matchIdx >= 0 ? existing[matchIdx] : null;
  const nowIso = new Date().toISOString();

  const record = buildMemoryEnvelope({
    ...prev,
    ...pref,
    id: pref.id || (prev ? prev.id : undefined),
    key: pref.key || (prev ? prev.key : rawKey || undefined),
    bucket: 'preferences',
    scope: paths.enclave,
    classification: paths.enclave,
    createdAtIso: prev ? prev.createdAtIso : pref.createdAtIso || nowIso,
    lastConfirmedIso: pref.lastConfirmedIso || nowIso,
  });

  if (matchIdx >= 0) {
    existing[matchIdx] = record;
  } else {
    existing.push(record);
  }

  // Enforce BUCKET_CAPS.preferences (<= 32): preserve pinned, newest updated, highest confidence/grpoScore.
  let bounded = existing;
  if (bounded.length > BUCKET_CAPS.preferences) {
    bounded = bounded
      .slice()
      .sort((a, b) => {
        if (a.id === record.id) return -1;
        if (b.id === record.id) return 1;
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        if ((b.confidence || 0) !== (a.confidence || 0)) return (b.confidence || 0) - (a.confidence || 0);
        if ((b.grpoScore || 0) !== (a.grpoScore || 0)) return (b.grpoScore || 0) - (a.grpoScore || 0);
        return String(b.lastConfirmedIso || '').localeCompare(String(a.lastConfirmedIso || ''));
      })
      .slice(0, BUCKET_CAPS.preferences);
  }

  writeJsonlRecords(paths.preferencesFile, bounded);
  return record;
}

// --- Tier 1: Insights (HYPERAGENT causal tuples with supersedes retirement, <= 64 cap) ---

function readInsights(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const all = readJsonlRecords(paths.insightsFile);
  if (opts.activeOnly === true) {
    return all.filter((item) => !item.supersededBy);
  }
  return all;
}

function recordInsight(insight = {}, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const existing = readJsonlRecords(paths.insightsFile);
  const nowIso = new Date().toISOString();

  const matchIdx = insight.id ? existing.findIndex((item) => item.id === insight.id) : -1;
  const prev = matchIdx >= 0 ? existing[matchIdx] : null;

  const record = buildMemoryEnvelope({
    ...prev,
    ...insight,
    id: insight.id || (prev ? prev.id : undefined),
    bucket: 'insights',
    scope: paths.enclave,
    classification: paths.enclave,
    createdAtIso: prev ? prev.createdAtIso : insight.createdAtIso || nowIso,
    lastConfirmedIso: insight.lastConfirmedIso || nowIso,
  });

  // Mark superseded predecessor so stale lore stops consuming turn injection budget.
  if (record.supersedes) {
    for (let i = 0; i < existing.length; i++) {
      if (existing[i].id === record.supersedes && existing[i].id !== record.id) {
        existing[i] = Object.assign({}, existing[i], {
          supersededBy: record.id,
          lastConfirmedIso: nowIso,
        });
      }
    }
  }

  if (matchIdx >= 0) {
    existing[matchIdx] = record;
  } else {
    existing.push(record);
  }

  let bounded = existing;
  if (bounded.length > BUCKET_CAPS.insights) {
    bounded = bounded
      .slice()
      .sort((a, b) => {
        if (a.id === record.id) return -1;
        if (b.id === record.id) return 1;
        const aSup = Boolean(a.supersededBy);
        const bSup = Boolean(b.supersededBy);
        if (aSup !== bSup) return aSup ? 1 : -1;
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        if ((b.grpoScore || 0) !== (a.grpoScore || 0)) return (b.grpoScore || 0) - (a.grpoScore || 0);
        return String(b.lastConfirmedIso || '').localeCompare(String(a.lastConfirmedIso || ''));
      })
      .slice(0, BUCKET_CAPS.insights);
  }

  writeJsonlRecords(paths.insightsFile, bounded);
  return record;
}

// --- Tier 1: Learned Skills (human-editable Markdown playbooks, <= 16 files cap) ---

function formatLearnedSkillMarkdown(meta, body) {
  const cleanBody = String(body || '').replace(/\r\n?/g, '\n').trim();
  const tagsYaml =
    Array.isArray(meta.tags) && meta.tags.length > 0
      ? `tags:\n${meta.tags.map((t) => `  - ${JSON.stringify(t)}`).join('\n')}`
      : 'tags: []';

  const lines = [
    '---',
    `id: ${JSON.stringify(meta.id)}`,
    `slug: ${JSON.stringify(meta.slug)}`,
    `personaId: ${JSON.stringify(PERSONA_ID)}`,
    `bucket: ${JSON.stringify('learned-skills')}`,
    `scope: ${JSON.stringify(meta.scope)}`,
    `trustTier: ${JSON.stringify(meta.trustTier)}`,
    `classification: ${JSON.stringify(meta.classification)}`,
    `confidence: ${meta.confidence}`,
    `grpoScore: ${meta.grpoScore}`,
    `pinned: ${Boolean(meta.pinned)}`,
    `supersedes: ${meta.supersedes === null ? 'null' : JSON.stringify(meta.supersedes)}`,
    `createdAtIso: ${JSON.stringify(meta.createdAtIso)}`,
    `lastConfirmedIso: ${JSON.stringify(meta.lastConfirmedIso)}`,
    `summary: ${JSON.stringify(meta.summary)}`,
    tagsYaml,
    '---',
    '',
    cleanBody || `# ${meta.slug}\n\n${meta.summary}`,
    '',
  ];
  return lines.join('\n');
}

function parseYamlScalar(raw) {
  const v = String(raw || '').trim();
  if (v === 'null' || v === '~') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v === '[]') return [];
  if (/^-?\d+(?:\.\d+)?$/.test(v)) return Number(v);
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    try {
      return JSON.parse(v.startsWith("'") ? `"${v.slice(1, -1).replace(/"/g, '\\"')}"` : v);
    } catch {
      return v.slice(1, -1);
    }
  }
  return v;
}

function parseLearnedSkillMarkdown(rawText, fallbackSlug) {
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta = {
    id: `mu-skill-${fallbackSlug}`,
    slug: fallbackSlug,
    personaId: PERSONA_ID,
    bucket: 'learned-skills',
    scope: 'commercial',
    trustTier: 'verified',
    classification: 'commercial',
    confidence: 0.85,
    grpoScore: 0,
    pinned: false,
    supersedes: null,
    createdAtIso: '',
    lastConfirmedIso: '',
    summary: '',
    tags: [],
  };
  let body = normalized.trim();

  if (match) {
    const front = match[1];
    body = match[2].trim();
    let inTags = false;
    for (const line of front.split('\n')) {
      if (inTags) {
        const tagMatch = line.match(/^\s+-\s+(.+)$/);
        if (tagMatch) {
          const val = parseYamlScalar(tagMatch[1]);
          if (val !== null && String(val).trim()) meta.tags.push(String(val));
          continue;
        }
        inTags = false;
      }
      const kv = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
      if (!kv) continue;
      const [, key, rawVal] = kv;
      if (key === 'tags' && rawVal.trim() === '') {
        meta.tags = [];
        inTags = true;
      } else {
        meta[key] = parseYamlScalar(rawVal);
      }
    }
  }

  return Object.assign({}, meta, { body });
}

function readLearnedSkills(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  if (!fs.existsSync(paths.learnedSkillsDir)) return [];
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(paths.learnedSkillsDir).sort();
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!name.endsWith('.md')) continue;
    const slug = name.slice(0, -3);
    if (!SLUG_RE.test(slug) || slug.includes('..')) continue;
    try {
      const fullPath = canonicalizeContained(paths.learnedSkillsDir, name);
      const lst = fs.lstatSync(fullPath);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const parsed = parseLearnedSkillMarkdown(fs.readFileSync(fullPath, 'utf8'), slug);
      parsed.filePath = fullPath;
      out.push(parsed);
    } catch {
      // Skip any symlink or escaped entry safely
    }
  }
  return out;
}

function writeLearnedSkill(skill = {}, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const rawSlug = String(skill.slug || '').trim();
  const slug = validateSlug(rawSlug, 'learned-skill slug');

  // Strictly reject sensitive tokens (secrets, URLs, IPs, emails, PII, CUI/PHI/PAN, local paths).
  const rawChecks = [
    ['title', skill.title],
    ['summary', skill.summary],
    ['body', skill.body !== undefined ? skill.body : skill.content],
    ...(Array.isArray(skill.tags) ? skill.tags.map((t, i) => [`tags[${i}]`, t]) : []),
  ];
  for (const [field, value] of rawChecks) {
    if (value === undefined || value === null) continue;
    const violation = findSensitiveViolation(String(value));
    if (violation) {
      throw new Error(
        `Censorship violation (${violation}) in learned-skill "${slug}" field "${field}": secrets, URLs, IPs, emails, PII, CUI/PHI/PAN, and local paths are strictly forbidden`
      );
    }
  }

  ensurePrivateDir(paths.learnedSkillsDir);
  const filePath = canonicalizeContained(paths.learnedSkillsDir, `${slug}.md`);

  const existingSkills = readLearnedSkills(opts);
  const existing = existingSkills.find((s) => s.slug === slug) || null;

  // Enforce <= 16 learned-skills cap when creating a new file.
  if (!existing && existingSkills.length >= BUCKET_CAPS['learned-skills']) {
    const evictable = existingSkills
      .filter((s) => !s.pinned)
      .sort((a, b) => {
        if ((a.grpoScore || 0) !== (b.grpoScore || 0)) return (a.grpoScore || 0) - (b.grpoScore || 0);
        return String(a.lastConfirmedIso || '').localeCompare(String(b.lastConfirmedIso || ''));
      });
    if (evictable.length === 0) {
      throw new Error(
        `learned-skills bucket cap (${BUCKET_CAPS['learned-skills']}) reached with all skills pinned`
      );
    }
    const victimPath = canonicalizeContained(paths.learnedSkillsDir, `${evictable[0].slug}.md`);
    try {
      fs.unlinkSync(victimPath);
    } catch {
      // Best-effort eviction
    }
  }

  const nowIso = new Date().toISOString();
  const body = String(
    skill.body !== undefined
      ? skill.body
      : skill.content !== undefined
        ? skill.content
        : existing
          ? existing.body
          : ''
  )
    .replace(/\r\n?/g, '\n')
    .trim();

  const meta = buildMemoryEnvelope({
    ...existing,
    ...skill,
    id: skill.id || (existing ? existing.id : `mu-skill-${slug}`),
    slug,
    bucket: 'learned-skills',
    scope: paths.enclave,
    classification: paths.enclave,
    summary:
      skill.summary !== undefined
        ? skill.summary
        : existing && existing.summary
          ? existing.summary
          : skill.title || slug,
    createdAtIso: existing ? existing.createdAtIso : skill.createdAtIso || nowIso,
    lastConfirmedIso: skill.lastConfirmedIso || nowIso,
  });

  const markdown = formatLearnedSkillMarkdown(meta, body);
  const mdViolation = findSensitiveViolation(markdown);
  if (mdViolation) {
    throw new Error(`Censorship violation (${mdViolation}) in rendered learned-skill "${slug}"`);
  }

  writeAtomic(filePath, markdown, 0o600);
  return Object.assign({}, meta, { body, filePath });
}

// --- Tier 1: Dead Ends (INV-15 cross-session failure memory, <= 64 cap) ---

function readDeadEnds(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  return readJsonlRecords(paths.deadEndsFile);
}

function recordDeadEnd(deadEnd = {}, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const existing = readJsonlRecords(paths.deadEndsFile);
  const nowIso = new Date().toISOString();

  const domain = sanitizeText(String(deadEnd.domain || 'general'), 64);
  const signature = sanitizeText(String(deadEnd.signature || deadEnd.summary || ''), 240);
  const failureHash = computeFailureHash(domain, signature);

  const matchIdx = existing.findIndex(
    (item) =>
      item.failureHash === failureHash ||
      (deadEnd.id && item.id === deadEnd.id)
  );
  const prev = matchIdx >= 0 ? existing[matchIdx] : null;
  const occurrences = prev ? Math.max(1, Number(prev.occurrences) || 1) + 1 : Math.max(1, Number(deadEnd.occurrences) || 1);

  const record = buildMemoryEnvelope({
    ...prev,
    ...deadEnd,
    id: deadEnd.id || (prev ? prev.id : `mu-dead-${failureHash.slice(0, 8)}`),
    bucket: 'dead-ends',
    scope: paths.enclave,
    classification: paths.enclave,
    domain,
    signature,
    failureHash,
    occurrences,
    rootCause: deadEnd.rootCause !== undefined ? deadEnd.rootCause : prev ? prev.rootCause : '',
    avoidanceRule:
      deadEnd.avoidanceRule !== undefined ? deadEnd.avoidanceRule : prev ? prev.avoidanceRule : '',
    createdAtIso: prev ? prev.createdAtIso : deadEnd.createdAtIso || nowIso,
    lastConfirmedIso: deadEnd.lastConfirmedIso || nowIso,
  });

  if (matchIdx >= 0) {
    existing[matchIdx] = record;
  } else {
    existing.push(record);
  }

  let bounded = existing;
  if (bounded.length > BUCKET_CAPS['dead-ends']) {
    bounded = bounded
      .slice()
      .sort((a, b) => {
        if (a.id === record.id) return -1;
        if (b.id === record.id) return 1;
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        if ((b.occurrences || 1) !== (a.occurrences || 1)) return (b.occurrences || 1) - (a.occurrences || 1);
        return String(b.lastConfirmedIso || '').localeCompare(String(a.lastConfirmedIso || ''));
      })
      .slice(0, BUCKET_CAPS['dead-ends']);
  }

  writeJsonlRecords(paths.deadEndsFile, bounded);
  return record;
}

// --- Tier 2: Team Shared Memory (canon-truth.json & causal-graph.jsonl) ---

function readTeamCanonTruth(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  if (!fs.existsSync(paths.canonTruthFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(paths.canonTruthFile, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeTeamCanonTruth(patch = {}, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const existing = readTeamCanonTruth(opts) || {
    schemaVersion: 1,
    scope: paths.enclave,
    classification: paths.enclave,
    teamSlug: paths.teamSlug,
    kpiTaxonomy: [],
    marginFloors: {},
    architecturalTruth: [],
  };

  const merged = Object.assign({}, existing, deepSanitizeValue(patch && typeof patch === 'object' ? patch : {}, 320), {
    schemaVersion: 1,
    scope: paths.enclave,
    classification: paths.enclave,
    teamSlug: paths.teamSlug,
    updatedAtIso: new Date().toISOString(),
  });

  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  const violation = findSensitiveViolation(serialized);
  if (violation) {
    throw new Error(`Team canon-truth censorship violation (${violation})`);
  }
  ensurePrivateDir(paths.teamDir);
  writeAtomic(paths.canonTruthFile, serialized, 0o600);
  return merged;
}

function readCausalGraph(opts = {}) {
  const paths = resolveMemoryPaths(opts);
  return readJsonlRecords(paths.causalGraphFile);
}

function appendCausalLink(link = {}, opts = {}) {
  const paths = resolveMemoryPaths(opts);
  const record = buildMemoryEnvelope({
    ...link,
    bucket: 'causal-graph',
    scope: paths.enclave,
    classification: paths.enclave,
  });
  return appendJsonlRecord(paths.causalGraphFile, record);
}

module.exports = {
  PERSONA_ID,
  MEMORY_BUCKETS,
  BUCKET_CAPS,
  REGULATED_ENCLAVES,
  VALID_ENCLAVES,
  MIN_INJECTION_TOKEN_BUDGET,
  DEFAULT_INJECTION_TOKEN_BUDGET,
  MAX_INJECTION_TOKEN_BUDGET,
  MAX_JSONL_BYTES,
  PREFERENCE_PRUNE_CONFIDENCE,
  SLUG_RE,
  estimateTokens,
  validateSlug,
  canonicalizeContained,
  resolveCrewConfigDir,
  resolveMemoryPaths,
  computeFailureHash,
  buildMemoryEnvelope,
  serializeJsonlLine,
  applyPreferenceDecay,
  readPreferences,
  upsertPreference,
  readInsights,
  recordInsight,
  readLearnedSkills,
  writeLearnedSkill,
  readDeadEnds,
  recordDeadEnd,
  readTeamCanonTruth,
  writeTeamCanonTruth,
  readCausalGraph,
  appendCausalLink,
};
