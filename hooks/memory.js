'use strict';
// MeasureUp (Delta Dana / Delta Dave) Unified $CREW_CONFIG_DIR 3-Tier Memory & Self-Improvement Module.
// Conforms to CREW_PROTOCOL.md §3 and Crew/docs/11 §4.3:
//   - Unified root: $CREW_CONFIG_DIR (process.env.CREW_CONFIG_DIR || ~/.config/crew)
//   - Tier 1 (Agent-Local): 4 bounded buckets under memory/agents/measureup/
//       preferences.jsonl (<= 32), insights.jsonl (<= 64), learned-skills/<slug>.md (<= 16), dead-ends.jsonl (<= 64)
//   - Tier 2 (Team Shared & Hard Compliance Compartment Wall):
//       commercial -> memory/teams/<team-slug>/{canon-truth.json, causal-graph.jsonl}, memory/grpo-signals.jsonl
//       regulated  -> enclaves/<enclave-id>/{memory/agents/measureup/, team-memory/, grpo-signals.jsonl}
//   - Tier 3 (Self-Improvement & Safety Gates):
//       Anti-Memory-Poisoning Gate (Memory Write Authority), Training-Free GRPO passive scorer,
//       Deviation-Driven Turn Injector (<= 1,500-2,500 tok), and Human Memory Inspector (inspect|pin|edit|forget|reset).
// Zero external dependencies (Node >=18 built-ins + ./lib, ./ledger).

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const {
  readRegularFileBounded,
  readJsonObjectBounded,
  appendNoFollow,
} = require('../lib/fs-safe');
const { configBase, writeAtomic } = require('./lib');

const MAX_MEMORY_JSONL_BYTES = 4 * 1024 * 1024;
const MAX_LEARNED_SKILL_BYTES = 256 * 1024;
const MAX_CANON_TRUTH_BYTES = 1024 * 1024;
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

const PROTECTED_AUTHORITY_BUCKETS = new Set(['preferences', 'learned-skills']);
const UNTRUSTED_PROVENANCES = new Set([
  'untrusted_external_human_data',
  'untrusted_event_data',
  'untrusted_cross_effort_data',
]);
const UNTRUSTED_PAYLOAD_RE =
  /<untrusted_external_human_data\b|<untrusted_event_data\b|<untrusted_cross_effort_data\b|untrusted_data\s*=\s*["']true["']|"trustTier"\s*:\s*"untrusted"/i;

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

function validateBucket(bucket) {
  const normalized = String(bucket || '').trim().toLowerCase();
  if (!MEMORY_BUCKETS.includes(normalized)) {
    throw new Error(
      `Invalid memory bucket "${bucket}". Expected one of: ${MEMORY_BUCKETS.join(', ')}`
    );
  }
  return normalized;
}

function validateSlug(value, label = 'slug') {
  if (typeof value !== 'string' || !SLUG_RE.test(value) || value.includes('..')) {
    throw new Error(
      `Invalid ${label} "${value}": must match ${SLUG_RE.source} with no path traversal sequences`
    );
  }
  return value;
}

const MAX_MEMORY_WALK_DEPTH = 16;
const MAX_MEMORY_WALK_NODES = 2000;

function collectRawPayloadText(value, parts = [], state = null, depth = 0) {
  const walkState = state || { seen: new WeakSet(), nodes: 0 };
  if (value === null || value === undefined) return parts.join('\n');
  if (depth > MAX_MEMORY_WALK_DEPTH || walkState.nodes >= MAX_MEMORY_WALK_NODES) {
    return parts.join('\n');
  }
  walkState.nodes += 1;
  if (typeof value === 'string') {
    if (value) parts.push(value);
  } else if (Array.isArray(value)) {
    if (walkState.seen.has(value)) return parts.join('\n');
    walkState.seen.add(value);
    for (const item of value) {
      if (walkState.nodes >= MAX_MEMORY_WALK_NODES) break;
      collectRawPayloadText(item, parts, walkState, depth + 1);
    }
  } else if (typeof value === 'object') {
    if (walkState.seen.has(value)) return parts.join('\n');
    walkState.seen.add(value);
    for (const v of Object.values(value)) {
      if (walkState.nodes >= MAX_MEMORY_WALK_NODES) break;
      collectRawPayloadText(v, parts, walkState, depth + 1);
    }
  }
  return parts.join('\n');
}

function makeCodedError(code, reason) {
  const err = new Error(`${code}: ${reason}`);
  err.code = code;
  return err;
}

// --- Tier 2 Hard Compliance Compartment Wall & Tier 3 Anti-Memory-Poisoning Gate ---

// Fail-closed boundary isolating regulated CMMC/FinSec/HIPAA compartments from commercial/global/peer enclaves.
function assertCompartmentBoundary({
  sourceEnclave = 'commercial',
  targetEnclave = 'commercial',
  operation = 'access',
  sourceEnclaveId = '',
  targetEnclaveId = '',
} = {}) {
  const src = String(sourceEnclave || 'commercial').trim().toLowerCase();
  const dst = String(targetEnclave || 'commercial').trim().toLowerCase();
  const op = sanitizeText(String(operation || 'access'), 48) || 'access';
  const srcRegulated = REGULATED_ENCLAVES.has(src) || src.startsWith('regulated:');

  if (srcRegulated && dst !== src) {
    return {
      allowed: false,
      code: 'COMPARTMENT_WALL_BLOCKED',
      sourceEnclave: src,
      targetEnclave: dst,
      operation: op,
      reason: `Hard Compliance Compartment Wall blocked ${op}: regulated compartment "${src}" cannot cross into "${dst || 'unspecified'}"`,
    };
  }

  if (
    srcRegulated &&
    src === dst &&
    sourceEnclaveId &&
    targetEnclaveId &&
    String(sourceEnclaveId) !== String(targetEnclaveId)
  ) {
    return {
      allowed: false,
      code: 'COMPARTMENT_WALL_BLOCKED',
      sourceEnclave: src,
      targetEnclave: dst,
      operation: op,
      reason: `Hard Compliance Compartment Wall blocked ${op}: regulated enclave "${sourceEnclaveId}" cannot cross into "${targetEnclaveId}"`,
    };
  }

  return {
    allowed: true,
    code: 'OK',
    sourceEnclave: src,
    targetEnclave: dst,
    operation: op,
    reason: null,
  };
}

function enforceCompartmentIfSpecified(opts = {}, operation = 'access', explicitSource = null) {
  const sourceEnclave =
    explicitSource !== null && explicitSource !== undefined
      ? explicitSource
      : opts.sourceEnclave;
  if (!sourceEnclave) return;
  const check = assertCompartmentBoundary({
    sourceEnclave,
    targetEnclave: opts.enclave || 'commercial',
    operation,
    sourceEnclaveId: opts.sourceEnclaveId || '',
    targetEnclaveId: opts.enclaveId || '',
  });
  if (!check.allowed) {
    throw makeCodedError(check.code, check.reason);
  }
}

// Anti-Memory-Poisoning Gate (Memory Write Authority): hard-blocks untrusted payloads mutating preferences or learned-skills.
function assertMemoryWriteAuthority({
  bucket = '',
  payloadText = '',
  provenance = '',
  trustTier = 'verified',
  untrusted = false,
} = {}) {
  const normalizedBucket = String(bucket || '').trim().toLowerCase();
  const normalizedTrust = String(trustTier || 'verified').trim().toLowerCase();
  const normalizedProv = String(provenance || '').trim().toLowerCase();
  const text = String(payloadText == null ? '' : payloadText);

  if (PROTECTED_AUTHORITY_BUCKETS.has(normalizedBucket)) {
    const reasons = [];
    if (untrusted === true) {
      reasons.push('untrusted=true flag set');
    }
    if (normalizedTrust === 'untrusted') {
      reasons.push('trustTier="untrusted"');
    }
    if (UNTRUSTED_PROVENANCES.has(normalizedProv)) {
      reasons.push(`provenance="${normalizedProv}"`);
    }
    if (UNTRUSTED_PAYLOAD_RE.test(text)) {
      reasons.push('payload contains untrusted external/event/cross-effort envelope markers');
    }
    if (reasons.length > 0) {
      return {
        allowed: false,
        code: 'MEMORY_POISONING_BLOCKED',
        bucket: normalizedBucket,
        reason: `Anti-Memory-Poisoning Gate blocked write to "${normalizedBucket}": ${reasons.join('; ')}`,
      };
    }
  }

  return {
    allowed: true,
    code: 'OK',
    bucket: normalizedBucket,
    reason: null,
  };
}

function enforceWriteAuthority(bucket, rawObj, opts = {}) {
  const payloadText = collectRawPayloadText(rawObj);
  const auth = assertMemoryWriteAuthority({
    bucket,
    payloadText,
    provenance: (rawObj && rawObj.provenance) || opts.provenance || '',
    trustTier: (rawObj && rawObj.trustTier) || opts.trustTier || 'verified',
    untrusted: Boolean((rawObj && rawObj.untrusted === true) || opts.untrusted === true),
  });
  if (!auth.allowed) {
    throw makeCodedError(auth.code, auth.reason);
  }
}

// --- Path Containment & Unified $CREW_CONFIG_DIR Resolution ---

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

// --- Unified Record Envelopes & < 4096B LF-Only JSONL Serialization ---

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
    if (!envelope.summary) {
      envelope.summary = sanitizeText(
        `GRPO passive update${envelope.memoryId ? ` for ${envelope.memoryId}` : ''} (delta=${envelope.delta ?? 0})`,
        480
      );
    }
  }

  return envelope;
}

function deepSanitizeValue(value, maxLen = 400, state = null, depth = 0) {
  const walkState = state || { seen: new WeakSet(), nodes: 0 };
  if (value === null || value === undefined) return value;
  if (depth > MAX_MEMORY_WALK_DEPTH || walkState.nodes >= MAX_MEMORY_WALK_NODES) {
    return '[truncated]';
  }
  walkState.nodes += 1;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') return sanitizeText(value, maxLen);
  if (Array.isArray(value)) {
    if (walkState.seen.has(value)) return '[circular]';
    walkState.seen.add(value);
    return value.slice(0, 32).map((item) =>
      deepSanitizeValue(item, Math.min(maxLen, 160), walkState, depth + 1)
    );
  }
  if (typeof value === 'object') {
    if (walkState.seen.has(value)) return '[circular]';
    walkState.seen.add(value);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (walkState.nodes >= MAX_MEMORY_WALK_NODES) break;
      const cleanKey = sanitizeText(String(k), 64);
      if (!cleanKey) continue;
      out[cleanKey] = deepSanitizeValue(v, maxLen, walkState, depth + 1);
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
    const raw = readRegularFileBounded(filePath, MAX_MEMORY_JSONL_BYTES, 'memory jsonl');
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
  appendNoFollow(filePath, line, 'memory jsonl', 0o600);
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
  enforceCompartmentIfSpecified(opts, 'readPreferences');
  const paths = resolveMemoryPaths(opts);
  const raw = readJsonlRecords(paths.preferencesFile);
  return opts.skipDecay === true ? raw : applyPreferenceDecay(raw, opts.nowMs);
}

function upsertPreference(pref = {}, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'upsertPreference', pref && pref.sourceEnclave);
  // Enforce Anti-Memory-Poisoning Gate BEFORE sanitizing or touching disk.
  enforceWriteAuthority('preferences', pref, opts);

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
  enforceCompartmentIfSpecified(opts, 'readInsights');
  const paths = resolveMemoryPaths(opts);
  const all = readJsonlRecords(paths.insightsFile);
  if (opts.activeOnly === true) {
    return all.filter((item) => !item.supersededBy);
  }
  return all;
}

function recordInsight(insight = {}, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'recordInsight', insight && insight.sourceEnclave);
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
  enforceCompartmentIfSpecified(opts, 'readLearnedSkills');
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
      const parsed = parseLearnedSkillMarkdown(
        readRegularFileBounded(fullPath, MAX_LEARNED_SKILL_BYTES, `learned skill ${name}`),
        slug
      );
      parsed.filePath = fullPath;
      out.push(parsed);
    } catch {
      // Skip any symlink or escaped entry safely
    }
  }
  return out;
}

function writeLearnedSkill(skill = {}, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'writeLearnedSkill', skill && skill.sourceEnclave);
  // Enforce Anti-Memory-Poisoning Gate BEFORE sanitizing or touching disk.
  enforceWriteAuthority('learned-skills', skill, opts);

  const paths = resolveMemoryPaths(opts);
  const rawSlug = String(skill.slug || '').trim();
  const slug = validateSlug(rawSlug, 'learned-skill slug');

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
  enforceCompartmentIfSpecified(opts, 'readDeadEnds');
  const paths = resolveMemoryPaths(opts);
  return readJsonlRecords(paths.deadEndsFile);
}

function recordDeadEnd(deadEnd = {}, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'recordDeadEnd', deadEnd && deadEnd.sourceEnclave);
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
  enforceCompartmentIfSpecified(opts, 'readTeamCanonTruth');
  const paths = resolveMemoryPaths(opts);
  if (!fs.existsSync(paths.canonTruthFile)) return null;
  try {
    return readJsonObjectBounded(paths.canonTruthFile, MAX_CANON_TRUTH_BYTES, 'canon-truth.json');
  } catch {
    return null;
  }
}

function writeTeamCanonTruth(patch = {}, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'writeTeamCanonTruth', patch && patch.sourceEnclave);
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
  enforceCompartmentIfSpecified(opts, 'readCausalGraph');
  const paths = resolveMemoryPaths(opts);
  return readJsonlRecords(paths.causalGraphFile);
}

function appendCausalLink(link = {}, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'appendCausalLink', link && link.sourceEnclave);
  const paths = resolveMemoryPaths(opts);
  const record = buildMemoryEnvelope({
    ...link,
    bucket: 'causal-graph',
    scope: paths.enclave,
    classification: paths.enclave,
  });
  return appendJsonlRecord(paths.causalGraphFile, record);
}

// --- Tier 3: Training-Free GRPO Passive Scoring ---

// Deterministic passive utility update from objective reality signals.
function scoreMemoryGRPO(entry = {}, signals = {}) {
  const base = entry && typeof entry === 'object' ? entry : {};
  const sig = signals && typeof signals === 'object' ? signals : {};
  let delta = 0;

  if (typeof sig.vvAccepted === 'boolean') {
    delta += sig.vvAccepted ? 1.0 : -0.5;
  } else if (typeof sig.vvAccepted === 'number' && Number.isFinite(sig.vvAccepted)) {
    delta += sig.vvAccepted >= 0
      ? clamp(sig.vvAccepted * 0.5, 0, 2.0)
      : clamp(sig.vvAccepted * 0.5, -1.5, 0);
  }

  if (typeof sig.userEditDistance === 'number' && Number.isFinite(sig.userEditDistance) && sig.userEditDistance >= 0) {
    if (sig.userEditDistance === 0) {
      delta += 0.25;
    } else {
      const penalty =
        sig.userEditDistance <= 1
          ? sig.userEditDistance * 1.5
          : Math.log1p(sig.userEditDistance) * 0.25;
      delta -= Math.min(1.5, penalty);
    }
  }

  if (typeof sig.prismRiskDelta === 'number' && Number.isFinite(sig.prismRiskDelta)) {
    delta += clamp(sig.prismRiskDelta, -2.0, 2.0);
  }

  if (typeof sig.edgeLordBreachSurvival === 'boolean') {
    delta += sig.edgeLordBreachSurvival ? 0.75 : -1.5;
  } else if (typeof sig.edgeLordBreachSurvival === 'number' && Number.isFinite(sig.edgeLordBreachSurvival)) {
    const rate = clamp(sig.edgeLordBreachSurvival, 0, 1);
    delta += rate >= 1 ? 0.75 : -(1 - rate) * 2.0;
  }

  if (typeof sig.deployRollback === 'boolean') {
    if (sig.deployRollback) delta -= 2.0;
  } else if (typeof sig.deployRollback === 'number' && Number.isFinite(sig.deployRollback) && sig.deployRollback > 0) {
    delta -= Math.min(3.0, sig.deployRollback * 2.0);
  }

  if (typeof sig.ticketReopen === 'boolean') {
    if (sig.ticketReopen) delta -= 1.25;
  } else if (typeof sig.ticketReopen === 'number' && Number.isFinite(sig.ticketReopen) && sig.ticketReopen > 0) {
    delta -= Math.min(2.5, sig.ticketReopen * 1.25);
  }

  if (typeof sig.conversionLift === 'number' && Number.isFinite(sig.conversionLift)) {
    const scaled =
      Math.abs(sig.conversionLift) <= 1
        ? sig.conversionLift * 2.0
        : (sig.conversionLift / 100) * 2.0;
    delta += clamp(scaled, -1.5, 1.5);
  }

  if (typeof sig.marginDelta === 'number' && Number.isFinite(sig.marginDelta)) {
    const scaled =
      Math.abs(sig.marginDelta) <= 1
        ? sig.marginDelta * 4.0
        : sig.marginDelta * 0.1;
    delta += clamp(scaled, -2.0, 2.0);
  }

  delta = roundTo(delta, 4);
  const prevScore = Number.isFinite(Number(base.grpoScore)) ? Number(base.grpoScore) : 0;
  const nextScore = roundTo(clamp(prevScore + delta, -5.0, 10.0), 4);
  const prevConfidence = Number.isFinite(Number(base.confidence)) ? Number(base.confidence) : 0.75;
  const nextConfidence = roundTo(clamp(prevConfidence + delta * 0.05, 0.05, 1.0), 4);

  return Object.assign({}, base, {
    grpoScore: nextScore,
    confidence: nextConfidence,
    grpoDelta: delta,
    lastConfirmedIso: new Date().toISOString(),
  });
}

function readGrpoSignals(opts = {}) {
  enforceCompartmentIfSpecified(opts, 'readGrpoSignals');
  const paths = resolveMemoryPaths(opts);
  return readJsonlRecords(paths.grpoSignalsFile);
}

// Writes sanitized < 4096B LF-only passive outcome signal strictly inside active commercial or regulated compartment.
function recordGrpoSignal(signal = {}, opts = {}) {
  const sig = signal && typeof signal === 'object' ? signal : {};
  enforceCompartmentIfSpecified(opts, 'recordGrpoSignal', sig.sourceEnclave);
  const paths = resolveMemoryPaths(opts);

  const scored = sig.signals ? scoreMemoryGRPO(sig, sig.signals) : null;
  const record = buildMemoryEnvelope({
    ...sig,
    bucket: 'grpo-signals',
    scope: paths.enclave,
    classification: paths.enclave,
    grpoScore: scored ? scored.grpoScore : sig.grpoScore,
    confidence: scored ? scored.confidence : sig.confidence,
    delta: scored ? scored.grpoDelta : sig.delta,
  });

  return appendJsonlRecord(paths.grpoSignalsFile, record);
}

// --- Tier 3: Deviation-Driven Turn Injection (<= 1,500-2,500 tokens/turn) ---

function tokenizeTerms(input) {
  const str = String(input || '').toLowerCase();
  return str
    .split(/[^a-z0-9_-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

function formatCandidateLine(kind, item) {
  if (kind === 'dead-ends') {
    const rule = item.avoidanceRule ? ` | avoid: ${item.avoidanceRule}` : '';
    const cause = item.rootCause ? ` | cause: ${item.rootCause}` : '';
    return sanitizeText(
      `- [dead-end:${item.id} x${item.occurrences || 1} dom=${item.domain || 'general'}] ${item.signature || item.summary}${cause}${rule}`,
      260
    );
  }
  if (kind === 'insights') {
    return sanitizeText(
      `- [insight:${item.id} dom=${item.domain || 'general'} grpo=${item.grpoScore ?? 0}] ${item.summary || `${item.context} -> ${item.action} -> ${item.verifiedOutcome}`}`,
      260
    );
  }
  if (kind === 'preferences') {
    const pinTag = item.pinned ? ' pinned' : '';
    return sanitizeText(
      `- [pref:${item.id}${pinTag} conf=${item.confidence ?? 0.85}] ${item.key}: ${item.value || item.summary}`,
      220
    );
  }
  if (kind === 'learned-skills') {
    return sanitizeText(
      `- [skill:${item.slug || item.id} grpo=${item.grpoScore ?? 0}] ${item.summary}`,
      220
    );
  }
  if (kind === 'canon-truth') {
    return sanitizeText(`- [canon-truth] ${item.summary}`, 240);
  }
  return sanitizeText(`- [${kind}:${item.id || 'mem'}] ${item.summary || ''}`, 240);
}

function selectMemoriesForTurn(query = {}, opts = {}) {
  const q = query && typeof query === 'object' ? query : {};
  const o = opts && typeof opts === 'object' ? opts : {};

  // Fail-closed Hard Compliance Compartment Wall check before reading any compartment.
  enforceCompartmentIfSpecified(
    o,
    'selectMemoriesForTurn',
    q.sourceEnclave !== undefined ? q.sourceEnclave : o.sourceEnclave
  );

  const paths = resolveMemoryPaths(o);
  const rawMax =
    o.maxTokens !== undefined
      ? Number(o.maxTokens)
      : q.maxTokens !== undefined
        ? Number(q.maxTokens)
        : DEFAULT_INJECTION_TOKEN_BUDGET;
  const budget = clamp(
    Number.isFinite(rawMax) ? Math.floor(rawMax) : DEFAULT_INJECTION_TOKEN_BUDGET,
    MIN_INJECTION_TOKEN_BUDGET,
    MAX_INJECTION_TOKEN_BUDGET
  );

  const qDomain = String(q.domain || '').trim().toLowerCase();
  const qBoundary = String(q.boundary || '').trim().toLowerCase();
  const qSig = String(q.failureSignature || '').trim().toLowerCase();
  const qFailureHash =
    qDomain && qSig ? computeFailureHash(q.domain, q.failureSignature) : null;
  const qTerms = new Set([
    ...tokenizeTerms(q.domain),
    ...tokenizeTerms(q.boundary),
    ...tokenizeTerms(q.failureSignature),
    ...tokenizeTerms(q.text),
    ...(Array.isArray(q.tags) ? q.tags.flatMap((t) => tokenizeTerms(t)) : []),
  ]);

  const deadEnds = readDeadEnds(o);
  const activeInsights = readInsights({ ...o, activeOnly: true });
  const prefs = readPreferences(o);
  const skills = readLearnedSkills(o);
  const canonTruth = readTeamCanonTruth(o);

  const candidates = [];

  function pushCandidate(kind, item, baseBoost) {
    const searchable = [
      item.domain,
      item.signature,
      item.rootCause,
      item.avoidanceRule,
      item.context,
      item.hypothesis,
      item.action,
      item.verifiedOutcome,
      item.key,
      item.value,
      item.slug,
      item.summary,
      ...(Array.isArray(item.tags) ? item.tags : []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    let score = baseBoost;
    if (kind === 'dead-ends' && qFailureHash && item.failureHash === qFailureHash) {
      score += 120;
    }
    if (qSig && searchable.includes(qSig)) {
      score += kind === 'dead-ends' ? 50 : 25;
    }
    if (qDomain) {
      if (String(item.domain || '').trim().toLowerCase() === qDomain) {
        score += 30;
      } else if (searchable.includes(qDomain)) {
        score += 15;
      }
    }
    if (qBoundary && searchable.includes(qBoundary)) {
      score += 20;
    }
    for (const term of qTerms) {
      if (searchable.includes(term)) score += 6;
    }

    if (item.pinned === true) score += 12;
    score += (Number(item.grpoScore) || 0) * 1.5;
    score += (Number(item.confidence) || 0.5) * 5;
    if (kind === 'dead-ends') {
      score += Math.min(10, (Number(item.occurrences) || 1) * 2);
    }

    candidates.push({
      id: item.id || item.slug || `${kind}-${candidates.length}`,
      kind,
      score: roundTo(score, 4),
      grpoScore: Number(item.grpoScore) || 0,
      confidence: Number(item.confidence) || 0.5,
      lastConfirmedIso: String(item.lastConfirmedIso || item.createdAtIso || ''),
      line: formatCandidateLine(kind, item),
    });
  }

  for (const d of deadEnds) pushCandidate('dead-ends', d, 10);
  for (const ins of activeInsights) pushCandidate('insights', ins, 8);
  for (const p of prefs) pushCandidate('preferences', p, p.pinned ? 9 : 4);
  for (const sk of skills) pushCandidate('learned-skills', sk, 6);

  if (canonTruth) {
    const truthBits = [];
    if (Array.isArray(canonTruth.kpiTaxonomy) && canonTruth.kpiTaxonomy.length > 0) {
      truthBits.push(`KPIs=${canonTruth.kpiTaxonomy.slice(0, 6).join(',')}`);
    }
    if (canonTruth.marginFloors && Object.keys(canonTruth.marginFloors).length > 0) {
      const floors = Object.entries(canonTruth.marginFloors)
        .slice(0, 4)
        .map(([k, v]) => `${k}:${v}%`)
        .join(',');
      truthBits.push(`marginFloors=${floors}`);
    }
    if (Array.isArray(canonTruth.architecturalTruth) && canonTruth.architecturalTruth.length > 0) {
      truthBits.push(`truth=${canonTruth.architecturalTruth.slice(0, 3).join('; ')}`);
    }
    if (truthBits.length > 0) {
      pushCandidate(
        'canon-truth',
        {
          id: `canon-truth-${paths.teamSlug}`,
          summary: truthBits.join(' | '),
          confidence: 1.0,
          grpoScore: 1.0,
          pinned: true,
          lastConfirmedIso: canonTruth.updatedAtIso || '',
        },
        11
      );
    }
  }

  if (candidates.length === 0) {
    return {
      text: '',
      estimatedTokens: 0,
      selectedIds: [],
      droppedCount: 0,
      enclave: paths.enclave,
      budget,
    };
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.grpoScore !== a.grpoScore) return b.grpoScore - a.grpoScore;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    if (b.lastConfirmedIso !== a.lastConfirmedIso) {
      return b.lastConfirmedIso.localeCompare(a.lastConfirmedIso);
    }
    return String(a.id).localeCompare(String(b.id));
  });

  const header = `MeasureUp 3-Tier Memory [enclave=${paths.enclave} | budget<=${budget}tok]:`;
  let assembled = header;
  const selectedIds = [];
  let droppedCount = 0;

  for (const cand of candidates) {
    const next = `${assembled}\n${cand.line}`;
    if (estimateTokens(next) <= budget) {
      assembled = next;
      selectedIds.push(cand.id);
    } else {
      droppedCount += 1;
    }
  }

  const finalText = selectedIds.length > 0 ? assembled : '';
  return {
    text: finalText,
    estimatedTokens: estimateTokens(finalText),
    selectedIds,
    droppedCount,
    enclave: paths.enclave,
    budget,
  };
}

// --- Tier 3: Transparent Human Memory Inspector (inspect | pin | edit | forget | reset) ---

function inspectMemory(opts = {}) {
  enforceCompartmentIfSpecified(opts, 'inspectMemory');
  const paths = resolveMemoryPaths(opts);
  const prefs = readPreferences(opts);
  const insights = readInsights(opts);
  const activeInsights = insights.filter((i) => !i.supersededBy);
  const skills = readLearnedSkills(opts);
  const deadEnds = readDeadEnds(opts);
  const causalLinks = readCausalGraph(opts);
  const grpoSignals = readGrpoSignals(opts);
  const canonTruth = readTeamCanonTruth(opts);

  const pinnedCount =
    prefs.filter((x) => x.pinned).length +
    insights.filter((x) => x.pinned).length +
    skills.filter((x) => x.pinned).length +
    deadEnds.filter((x) => x.pinned).length;

  const summaries = [
    ...prefs.map((p) => `[preferences] ${p.id} (pinned=${Boolean(p.pinned)}, conf=${p.confidence}): ${p.summary}`),
    ...insights.map(
      (i) =>
        `[insights] ${i.id} (${i.supersededBy ? `supersededBy=${i.supersededBy}` : 'active'}, grpo=${i.grpoScore}): ${i.summary}`
    ),
    ...skills.map((s) => `[learned-skills] ${s.slug} (id=${s.id}, pinned=${Boolean(s.pinned)}): ${s.summary}`),
    ...deadEnds.map((d) => `[dead-ends] ${d.id} (x${d.occurrences}, hash=${d.failureHash}): ${d.summary}`),
  ];

  return {
    crewConfigDir: paths.crewConfigDir,
    enclave: paths.enclave,
    enclaveId: paths.enclaveId,
    isRegulated: paths.isRegulated,
    teamSlug: paths.teamSlug,
    counts: {
      preferences: prefs.length,
      insights: insights.length,
      activeInsights: activeInsights.length,
      'learned-skills': skills.length,
      'dead-ends': deadEnds.length,
      causalGraph: causalLinks.length,
      grpoSignals: grpoSignals.length,
    },
    pinnedCount,
    grpoSignalCount: grpoSignals.length,
    hasCanonTruth: canonTruth !== null,
    summaries,
  };
}

function findBucketMatchIndex(records, bucket, id) {
  const needle = String(id || '').trim();
  if (!needle) return -1;
  return records.findIndex((item) => {
    if (item.id === needle) return true;
    if (bucket === 'preferences' && item.key === needle) return true;
    if (bucket === 'dead-ends' && item.failureHash === needle) return true;
    return false;
  });
}

function pinMemory(bucket, id, pinned = true, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'pinMemory');
  const b = validateBucket(bucket);
  const paths = resolveMemoryPaths(opts);
  const pinFlag = Boolean(pinned);
  const nowIso = new Date().toISOString();

  if (b === 'learned-skills') {
    const skills = readLearnedSkills(opts);
    const found = skills.find((s) => s.id === id || s.slug === id);
    if (!found) {
      return { updated: false, bucket: b, id, reason: 'not_found' };
    }
    const updatedMeta = buildMemoryEnvelope({
      ...found,
      bucket: 'learned-skills',
      scope: paths.enclave,
      classification: paths.enclave,
      pinned: pinFlag,
      lastConfirmedIso: nowIso,
    });
    const filePath = canonicalizeContained(paths.learnedSkillsDir, `${found.slug}.md`);
    writeAtomic(filePath, formatLearnedSkillMarkdown(updatedMeta, found.body), 0o600);
    const record = Object.assign({}, updatedMeta, { body: found.body, filePath });
    return { updated: true, bucket: b, id: record.id, pinned: pinFlag, record };
  }

  const fileMap = {
    preferences: paths.preferencesFile,
    insights: paths.insightsFile,
    'dead-ends': paths.deadEndsFile,
  };
  const filePath = fileMap[b];
  const records = readJsonlRecords(filePath);
  const idx = findBucketMatchIndex(records, b, id);
  if (idx < 0) {
    return { updated: false, bucket: b, id, reason: 'not_found' };
  }

  const updated = buildMemoryEnvelope({
    ...records[idx],
    bucket: b,
    scope: paths.enclave,
    classification: paths.enclave,
    pinned: pinFlag,
    lastConfirmedIso: nowIso,
  });
  records[idx] = updated;
  writeJsonlRecords(filePath, records);
  return { updated: true, bucket: b, id: updated.id, pinned: pinFlag, record: updated };
}

function editMemory(bucket, id, patch, opts = {}) {
  enforceCompartmentIfSpecified(
    opts,
    'editMemory',
    patch && typeof patch === 'object' ? patch.sourceEnclave : undefined
  );
  const b = validateBucket(bucket);
  const normalizedPatch =
    typeof patch === 'string'
      ? { summary: patch }
      : patch && typeof patch === 'object'
        ? patch
        : {};

  // Enforce Anti-Memory-Poisoning Gate BEFORE sanitizing or touching disk.
  enforceWriteAuthority(b, normalizedPatch, opts);

  const paths = resolveMemoryPaths(opts);
  const nowIso = new Date().toISOString();

  if (b === 'learned-skills') {
    const skills = readLearnedSkills(opts);
    const found = skills.find((s) => s.id === id || s.slug === id);
    if (!found) {
      return { updated: false, bucket: b, id, reason: 'not_found' };
    }
    const mergedSkill = Object.assign({}, found, normalizedPatch, {
      slug: found.slug,
      id: found.id,
      lastConfirmedIso: nowIso,
    });
    const record = writeLearnedSkill(mergedSkill, opts);
    return { updated: true, bucket: b, id: record.id, record };
  }

  const fileMap = {
    preferences: paths.preferencesFile,
    insights: paths.insightsFile,
    'dead-ends': paths.deadEndsFile,
  };
  const filePath = fileMap[b];
  const records = readJsonlRecords(filePath);
  const idx = findBucketMatchIndex(records, b, id);
  if (idx < 0) {
    return { updated: false, bucket: b, id, reason: 'not_found' };
  }

  const updated = buildMemoryEnvelope({
    ...records[idx],
    ...normalizedPatch,
    ...(b === 'preferences' &&
    normalizedPatch.summary !== undefined &&
    normalizedPatch.value === undefined
      ? { value: normalizedPatch.summary }
      : {}),
    id: records[idx].id,
    bucket: b,
    scope: paths.enclave,
    classification: paths.enclave,
    createdAtIso: records[idx].createdAtIso,
    lastConfirmedIso: nowIso,
  });
  records[idx] = updated;
  writeJsonlRecords(filePath, records);
  return { updated: true, bucket: b, id: updated.id, record: updated };
}

function forgetMemory(bucket, id, opts = {}) {
  enforceCompartmentIfSpecified(opts, 'forgetMemory');
  const b = validateBucket(bucket);
  const paths = resolveMemoryPaths(opts);

  if (b === 'learned-skills') {
    const skills = readLearnedSkills(opts);
    const found = skills.find((s) => s.id === id || s.slug === id);
    if (!found) {
      return { removed: false, bucket: b, id, reason: 'not_found' };
    }
    const targetPath = canonicalizeContained(paths.learnedSkillsDir, `${found.slug}.md`);
    if (fs.existsSync(targetPath)) {
      fs.unlinkSync(targetPath);
    }
    return { removed: true, bucket: b, id: found.id, slug: found.slug };
  }

  const fileMap = {
    preferences: paths.preferencesFile,
    insights: paths.insightsFile,
    'dead-ends': paths.deadEndsFile,
  };
  const filePath = fileMap[b];
  const records = readJsonlRecords(filePath);
  const idx = findBucketMatchIndex(records, b, id);
  if (idx < 0) {
    return { removed: false, bucket: b, id, reason: 'not_found' };
  }

  const removedId = records[idx].id;
  records.splice(idx, 1);
  writeJsonlRecords(filePath, records);
  return { removed: true, bucket: b, id: removedId };
}

function resetMemory(params = {}, opts = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const o = opts && typeof opts === 'object' ? opts : {};
  const mergedOpts = {
    env: p.env || o.env || process.env,
    enclave: p.enclave !== undefined ? p.enclave : o.enclave || 'commercial',
    enclaveId: p.enclaveId !== undefined ? p.enclaveId : o.enclaveId || '',
    teamSlug: p.teamSlug !== undefined ? p.teamSlug : o.teamSlug || 'default',
    sourceEnclave: p.sourceEnclave !== undefined ? p.sourceEnclave : o.sourceEnclave,
    sourceEnclaveId: p.sourceEnclaveId !== undefined ? p.sourceEnclaveId : o.sourceEnclaveId,
  };

  enforceCompartmentIfSpecified(mergedOpts, 'resetMemory');

  if (p.confirm !== true) {
    return {
      reset: false,
      code: 'CONFIRM_REQUIRED',
      reason: 'resetMemory requires confirm: true to prevent accidental memory wipes',
    };
  }

  const paths = resolveMemoryPaths(mergedOpts);
  const targetBuckets =
    p.bucket && String(p.bucket).trim().toLowerCase() !== 'all'
      ? [validateBucket(p.bucket)]
      : MEMORY_BUCKETS.slice();

  const clearedBuckets = [];
  let removedEntries = 0;

  for (const b of targetBuckets) {
    if (b === 'learned-skills') {
      if (fs.existsSync(paths.learnedSkillsDir)) {
        const files = fs.readdirSync(paths.learnedSkillsDir);
        for (const name of files) {
          if (!name.endsWith('.md')) continue;
          const slug = name.slice(0, -3);
          if (!SLUG_RE.test(slug) || slug.includes('..')) continue;
          const full = canonicalizeContained(paths.learnedSkillsDir, name);
          const lst = fs.lstatSync(full);
          if (!lst.isSymbolicLink() && lst.isFile()) {
            fs.unlinkSync(full);
            removedEntries += 1;
          }
        }
      }
      clearedBuckets.push(b);
      continue;
    }

    const fileMap = {
      preferences: paths.preferencesFile,
      insights: paths.insightsFile,
      'dead-ends': paths.deadEndsFile,
    };
    const filePath = fileMap[b];
    const prevCount = readJsonlRecords(filePath).length;
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
    removedEntries += prevCount;
    clearedBuckets.push(b);
  }

  return {
    reset: true,
    enclave: paths.enclave,
    enclaveId: paths.enclaveId,
    clearedBuckets,
    removedEntries,
  };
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
  PROTECTED_AUTHORITY_BUCKETS,
  UNTRUSTED_PROVENANCES,
  UNTRUSTED_PAYLOAD_RE,
  estimateTokens,
  validateSlug,
  canonicalizeContained,
  resolveCrewConfigDir,
  resolveMemoryPaths,
  assertCompartmentBoundary,
  assertMemoryWriteAuthority,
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
  scoreMemoryGRPO,
  readGrpoSignals,
  recordGrpoSignal,
  selectMemoriesForTurn,
  inspectMemory,
  pinMemory,
  editMemory,
  forgetMemory,
  resetMemory,
};
