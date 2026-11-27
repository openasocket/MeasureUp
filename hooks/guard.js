'use strict';
const _act = require('./activation');
// PreToolUse gatekeeper guard for MeasureUp (Delta Dana / Delta Dave):
//   full:     blocks immutable VIBES .ai-audit/ tampering, .crew.json Executive control-plane writes,
//             hardcoded secrets, single-owner Crew store violations (MEASUREUP_ROLE=worker on
//             .measureup.json and unauthorized writes to 12 sibling Crew stores), uncensored writes
//             to .measureup.json / .rainmaker-inbox.jsonl / Crew stores (<4096B LF-only on JSONL),
//             Anti-Memory-Poisoning Gate (Memory Write Authority) on $CREW_CONFIG_DIR memory buckets,
//             and Hard Compliance Compartment Wall (blocking CUI//, PHI:, ITAR, PCI PAN outside enclaves/).
//   paranoid: (or MEASUREUP_GATEKEEPER=1) additionally blocks generic literal credentials,
//             marking underpowered or SRM-failing experiments status="winner", approving below-floor
//             unit economics, passing failing crewBench gates, and unsafe shell/code bypasses.
//   lite/off: (or MEASUREUP_GUARD=0) passes through cleanly.

const fs = require('fs');
const path = require('path');
const {
  readInput,
  readLevel,
  recordGuardBlock,
  emitDeny,
  CREW_STORE_FILES,
  getSiblingStoreFiles,
  stateDir,
  defaultLevel,
} = require('./lib');
const {
  MEASUREUP_FILE,
  RAINMAKER_INBOX_FILE,
  MAX_INBOX_LINE_BYTES,
  PII_PATTERNS,
  normalizeUnicode,
  buildInspectionViews,
  luhnCheck,
  findSensitiveViolation,
  checkMeasureupJson,
  checkCrewStoreJson,
} = require('./ledger');
const {
  resolveCrewConfigDir,
  UNTRUSTED_PAYLOAD_RE,
} = require('./memory');

const FILE_MUTATION_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

const SECRETS = [
  ['private key', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/],
  ['AWS access key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/],
  ['Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
  ['Stripe live key', /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{16,}\b/],
  ['OpenAI API key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{20,}\b/],
];

const GENERIC_SECRET =
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\b\s*[:=]\s*["'`]([^"'`\s]{12,})["'`]/i;
const PLACEHOLDER =
  /(example|changeme|change_me|dummy|placeholder|your[_-]|xxxx|\*\*\*\*|<[^>]+>|\$\{|process\.env|os\.environ|getenv|test|fake|redacted)/i;

const UNSAFE_CODE = [
  [
    'TLS verification turned off',
    /\bverify\s*=\s*False\b|rejectUnauthorized\s*:\s*false|InsecureSkipVerify\s*:\s*true|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|CURLOPT_SSL_VERIFYPEER\s*,\s*(?:false|0)/,
  ],
];

const UNSAFE_SHELL = [
  [
    'piping a download straight into a shell',
    /\b(?:curl|wget)\b[^|;&\n]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/,
  ],
  [
    'TLS verification turned off',
    /\bcurl\b[^\n;&|]*\s(?:-k|--insecure)\b|NODE_TLS_REJECT_UNAUTHORIZED=0|GIT_SSL_NO_VERIFY=(?:1|true)|\bgit\s+config\b[^\n]*http\.sslVerify\s+false/,
  ],
  [
    'world-writable permissions',
    /\bchmod\s+(?:-R\s+)?(?:0?777|a\+rwx|o\+w)\b/,
  ],
  [
    'skipping git hooks',
    /\bgit\s+(?:commit|push)\b[^\n;&|]*\s--no-verify\b/,
  ],
];

// Dynamically resolves every OTHER registered persona's storeFile from $CREW_CONFIG_DIR/registry/personas/*.json
// merged with the built-in 13-persona fallback map (excluding MeasureUp's own .measureup.json).
function resolveSiblingStores(env = process.env) {
  return getSiblingStoreFiles('measureup', env);
}

const VIBES_PATH_RE = /(?:^|\/)\.ai-audit(?:\/|$)/;
const CREW_CONTROL_PATH_RE = /(?:^|\/)\.crew\.json$/;
const YAML_UNTRUSTED_TIER_RE = /^\s*trustTier\s*:\s*['"]?untrusted['"]?\s*$/im;

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function extractFilePath(input) {
  const i = input || {};
  return String(
    i.file_path || i.path || i.filePath || i.notebook_path || i.target_file || ''
  );
}

function normalizePosix(p) {
  const cleaned = normalizeUnicode(String(p || '')).replace(/\\/g, '/').trim();
  if (!cleaned) return '';
  return path.posix.normalize(cleaned);
}

// Normalizes every path-like token inside a shell command so ../ traversal cannot bypass regexes.
function normalizeShellCommandPaths(rawCmd) {
  return String(rawCmd || '').replace(/[^\s;&|"'`<>]+/g, (tok) => {
    if (!tok.includes('/') && !tok.includes('\\')) return tok;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(tok)) return tok;
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok.slice(0, eqIdx))) {
      return `${tok.slice(0, eqIdx + 1)}${normalizePosix(tok.slice(eqIdx + 1))}`;
    }
    return normalizePosix(tok);
  });
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NON_DELIM = '[^\\s;&|"\'`]';

// Detects mutating/destructive Bash invocations targeting a given normalized path regex pattern.
function findShellMutationMatch(normCmd, targetPatternSrc) {
  const boundaryEnd = '(?=$|[\\s;&|"\'`])';
  const mutatingCmd = new RegExp(
    `\\b(?:rm|rmdir|unlink|mv|cp|truncate|dd|shred|tee|chmod|chown|touch|install)\\b[^\\n;&|]*(?:^|[\\s"'=/:])${targetPatternSrc}${boundaryEnd}`,
    'm'
  );
  const m1 = mutatingCmd.exec(normCmd);
  if (m1) return m1;

  const redirect = new RegExp(
    `(?:^|[\\s0-9&])>>?\\s*['"]?[^\\s;&|'"]*${targetPatternSrc}${boundaryEnd}`,
    'm'
  );
  const m2 = redirect.exec(normCmd);
  if (m2) return m2;

  const inPlaceEdit = new RegExp(
    `\\b(?:sed|perl|ruby)\\b[^\\n;&|]*\\s-[^\\s]*i[^\\n;&|]*${targetPatternSrc}${boundaryEnd}`,
    'm'
  );
  const m3 = inPlaceEdit.exec(normCmd);
  if (m3) return m3;

  return null;
}

function findVibesTamper(tool, input) {
  const i = input || {};
  if (tool === 'Bash') {
    const normCmd = normalizeShellCommandPaths(i.command || '');
    const m = findShellMutationMatch(normCmd, '(?:[^\\s;&|"\'`]*\\/)?\\.ai-audit(?:\\/[^\\s;&|"\'`]*)?');
    if (m) return { where: 'this command', line: lineOf(normCmd, m.index) };
    return null;
  }
  if (FILE_MUTATION_TOOLS.has(tool)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    if (VIBES_PATH_RE.test(norm)) return { where: rawPath, line: 1 };
  }
  return null;
}

function findCrewControlTamper(tool, input) {
  const i = input || {};
  if (tool === 'Bash') {
    const normCmd = normalizeShellCommandPaths(i.command || '');
    const m = findShellMutationMatch(normCmd, '(?:[^\\s;&|"\'`]*\\/)?\\.crew\\.json');
    if (m) return { where: 'this command', line: lineOf(normCmd, m.index) };
    return null;
  }
  if (FILE_MUTATION_TOOLS.has(tool)) {
    const rawPath = extractFilePath(i);
    if (!rawPath) return null;
    const norm = normalizePosix(rawPath);
    if (CREW_CONTROL_PATH_RE.test(norm)) return { where: rawPath, line: 1 };
  }
  return null;
}

function findRegulatedMarker(text) {
  const str = String(text == null ? '' : text);
  const views = buildInspectionViews(str);
  for (const view of views) {
    for (const rule of PII_PATTERNS) {
      if (rule.name === 'ssn') continue;
      const m = rule.re.exec(view.text);
      if (m) {
        return {
          kind: view.kind === 'raw' ? rule.name : `${rule.name} [${view.kind}]`,
          line: view.kind === 'raw' ? lineOf(str, m.index) : 1,
        };
      }
    }
    const panCandidates = view.text.matchAll(/\b[3-6](?:[\d -]{12,22}\d)\b/g);
    for (const match of panCandidates) {
      const digits = match[0].replace(/\D+/g, '');
      if (digits.length >= 13 && digits.length <= 19 && luhnCheck(digits)) {
        return {
          kind: view.kind === 'raw' ? 'pci-pan' : `pci-pan [${view.kind}]`,
          line: view.kind === 'raw' ? lineOf(str, match.index) : 1,
        };
      }
    }
  }
  return null;
}

function classifyMemoryTarget(rawPath, env = process.env) {
  const norm = normalizePosix(rawPath);
  if (!norm) return null;
  const crewDir = normalizePosix(resolveCrewConfigDir(env)).replace(/\/+$/, '');
  const inCrewMemory =
    norm === `${crewDir}/memory` ||
    norm.startsWith(`${crewDir}/memory/`) ||
    /(?:^|\/)\.config\/crew\/memory(?:\/|$)/i.test(norm);
  const inCrewEnclave =
    norm === `${crewDir}/enclaves` ||
    norm.startsWith(`${crewDir}/enclaves/`) ||
    /(?:^|\/)enclaves\/[^/]+(?:\/|$)/i.test(norm);
  const isPreferencesFile = /(?:^|\/)preferences\.jsonl$/i.test(norm);
  const isLearnedSkillFile = /(?:^|\/)learned-skills\/[^/]+\.md$/i.test(norm);
  const isGrpoSignalsFile = /(?:^|\/)grpo-signals\.jsonl$/i.test(norm);
  const isOtherMemoryFile =
    /(?:^|\/)(?:insights|dead-ends|causal-graph)\.jsonl$/i.test(norm) ||
    /(?:^|\/)canon-truth\.json$/i.test(norm);

  if (
    !inCrewMemory &&
    !inCrewEnclave &&
    !isPreferencesFile &&
    !isLearnedSkillFile &&
    !isGrpoSignalsFile &&
    !isOtherMemoryFile
  ) {
    return null;
  }

  let bucket = 'memory';
  if (isPreferencesFile) bucket = 'preferences';
  else if (isLearnedSkillFile) bucket = 'learned-skills';
  else if (isGrpoSignalsFile) bucket = 'grpo-signals';

  return {
    norm,
    bucket,
    isProtectedAuthorityBucket:
      bucket === 'preferences' || bucket === 'learned-skills' || bucket === 'grpo-signals',
    isEnclavePath: inCrewEnclave,
    isCommercialMemoryPath: !inCrewEnclave && (inCrewMemory || isPreferencesFile || isLearnedSkillFile || isGrpoSignalsFile || isOtherMemoryFile),
  };
}

function findMemoryPoisoning(tool, input, env = process.env) {
  const i = input || {};
  const text = String(payload(tool, i) || '');
  if (!text) return null;

  const hasUntrusted =
    UNTRUSTED_PAYLOAD_RE.test(text) || YAML_UNTRUSTED_TIER_RE.test(text);
  if (!hasUntrusted) return null;

  if (FILE_MUTATION_TOOLS.has(tool)) {
    const rawPath = extractFilePath(i);
    const target = classifyMemoryTarget(rawPath, env);
    if (target && target.isProtectedAuthorityBucket) {
      const m = UNTRUSTED_PAYLOAD_RE.exec(text) || YAML_UNTRUSTED_TIER_RE.exec(text);
      return {
        bucket: target.bucket,
        where: rawPath,
        line: m ? lineOf(text, m.index) : 1,
      };
    }
    return null;
  }

  if (tool === 'Bash') {
    const normCmd = normalizeShellCommandPaths(text);
    const m = findShellMutationMatch(
      normCmd,
      '(?:[^\\s;&|"\'`]*\\/)?(?:preferences\\.jsonl|learned-skills\\/[^\\s;&|"\'`]+\\.md|grpo-signals\\.jsonl)'
    );
    if (m) {
      const bucket = normCmd.includes('learned-skills/')
        ? 'learned-skills'
        : normCmd.includes('grpo-signals.jsonl')
          ? 'grpo-signals'
          : 'preferences';
      return {
        bucket,
        where: 'this command',
        line: lineOf(normCmd, m.index),
      };
    }
  }

  return null;
}

function findCompartmentBreach(tool, input, env = process.env) {
  const i = input || {};
  const text = String(payload(tool, i) || '');
  if (!text) return null;
  const regulated = findRegulatedMarker(text);
  if (!regulated) return null;

  if (FILE_MUTATION_TOOLS.has(tool)) {
    const rawPath = extractFilePath(i);
    const norm = normalizePosix(rawPath);
    if (/(?:^|\/)\.measureup\.json$/.test(norm)) {
      return { marker: regulated.kind, where: rawPath, line: regulated.line, scope: '.measureup.json' };
    }
    const target = classifyMemoryTarget(rawPath, env);
    if (target && target.isCommercialMemoryPath) {
      return {
        marker: regulated.kind,
        where: rawPath,
        line: regulated.line,
        scope: 'commercial $CREW_CONFIG_DIR/memory/',
      };
    }
    return null;
  }

  if (tool === 'Bash') {
    const normCmd = normalizeShellCommandPaths(text);
    const crewDir = normalizePosix(resolveCrewConfigDir(env)).replace(/\/+$/, '');
    const commercialMemTarget = findShellMutationMatch(
      normCmd,
      `(?:${escapeRegExp(crewDir)}\\/memory(?:\\/${NON_DELIM}*)?|(?:${NON_DELIM}*\\/)?\\.config\\/crew\\/memory(?:\\/${NON_DELIM}*)?|(?:${NON_DELIM}*\\/)?\\.measureup\\.json)`
    );
    if (commercialMemTarget && !/(?:^|\/)enclaves\/[^/\s;&|'"]+\//.test(commercialMemTarget[0])) {
      return {
        marker: regulated.kind,
        where: 'this command',
        line: regulated.line,
        scope: 'commercial memory or .measureup.json',
      };
    }
  }

  return null;
}

function findSecret(text, level, env = process.env) {
  const str = String(text == null ? '' : text);
  const views = buildInspectionViews(str);
  const strict = level === 'paranoid' || (env && env.MEASUREUP_GATEKEEPER === '1');
  for (const view of views) {
    for (const [kind, re] of SECRETS) {
      const m = re.exec(view.text);
      if (m) {
        return {
          kind: view.kind === 'raw' ? kind : `${kind} (${view.kind})`,
          line: view.kind === 'raw' ? lineOf(str, m.index) : 1,
          view: view.kind,
        };
      }
    }
    if (strict) {
      const m = GENERIC_SECRET.exec(view.text);
      if (m && !PLACEHOLDER.test(m[1])) {
        return {
          kind:
            view.kind === 'raw'
              ? 'credential assigned a literal value'
              : `credential assigned a literal value (${view.kind})`,
          line: view.kind === 'raw' ? lineOf(str, m.index) : 1,
          view: view.kind,
        };
      }
    }
  }
  return null;
}

function findUnsafe(text, list) {
  for (const [kind, re] of list) {
    const m = re.exec(text);
    if (m) return { kind, line: lineOf(text, m.index) };
  }
  return null;
}

function payload(tool, input) {
  const i = input || {};
  switch (tool) {
    case 'Write':
      return i.content;
    case 'Edit':
      return i.new_string;
    case 'MultiEdit':
      return (i.edits || []).map((e) => e && e.new_string).join('\n');
    case 'NotebookEdit':
      return i.new_source;
    case 'Bash':
      return i.command;
    default:
      return '';
  }
}

function checkMeasureupEditFragment(tool, input, text, enforceStrictGates) {
  const violation = findSensitiveViolation(text);
  if (violation) {
    return `.measureup.json censorship violation (${violation}): secrets, URLs, IPs, emails, PII, CUI/PHI/PAN, internal hostnames, and local paths are strictly forbidden`;
  }

  // If the target .measureup.json exists on disk and old_string/edits can be simulated,
  // validate the full resulting JSON state (closes split-edit obfuscation & strict-gate bypasses).
  const filePath = extractFilePath(input);
  if (filePath && fs.existsSync(filePath)) {
    try {
      let simulated = fs.readFileSync(filePath, 'utf8');
      let applied = false;
      if (tool === 'Edit' && typeof input.old_string === 'string' && simulated.includes(input.old_string)) {
        simulated = simulated.replace(input.old_string, String(input.new_string || ''));
        applied = true;
      } else if (tool === 'MultiEdit' && Array.isArray(input.edits) && input.edits.length > 0) {
        let allApplied = true;
        for (const e of input.edits) {
          if (e && typeof e.old_string === 'string' && simulated.includes(e.old_string)) {
            simulated = simulated.replace(e.old_string, String(e.new_string || ''));
          } else {
            allApplied = false;
            break;
          }
        }
        applied = allApplied;
      }
      if (applied) {
        const simErr = checkMeasureupJson(simulated, { enforceStrictGates });
        if (simErr) return simErr;
      }
    } catch {
      // Fall through to deterministic fragment inspection
    }
  }

  if (!enforceStrictGates) return null;

  // Fragment inspection for paranoid / gatekeeper Edit & MultiEdit calls.
  if (/"status"\s*:\s*"winner"/i.test(text)) {
    const srmTrue = /"srmPassed"\s*:\s*true\b/.test(text);
    const powerTrue = /"powerMet"\s*:\s*true\b/.test(text);
    const srmFalse = /"srmPassed"\s*:\s*false\b/.test(text);
    const powerFalse = /"powerMet"\s*:\s*false\b/.test(text);
    if (srmFalse || powerFalse || !srmTrue || !powerTrue) {
      return 'cannot mark experiment status="winner" in paranoid/gatekeeper mode unless srmPassed=true and powerMet=true are verified in the update';
    }
  }

  if (/"marginStatus"\s*:\s*"approved"/i.test(text)) {
    const marginFalse = /"marginPositive"\s*:\s*false\b/.test(text);
    const marginTrue = /"marginPositive"\s*:\s*true\b/.test(text);
    const gmMatch = text.match(/"grossMarginPct"\s*:\s*(-?\d+(?:\.\d+)?)/);
    const flMatch = text.match(/"marginFloorPct"\s*:\s*(-?\d+(?:\.\d+)?)/);
    const gm = gmMatch ? Number(gmMatch[1]) : null;
    const fl = flMatch ? Number(flMatch[1]) : 70;
    if (marginFalse || (gm !== null && gm < fl) || (!marginTrue && (gm === null || gm < fl))) {
      return 'cannot mark unitEconomics marginStatus="approved" in paranoid/gatekeeper mode when grossMarginPct < marginFloorPct or marginPositive === false';
    }
  }

  const maxRndMatch = text.match(/"reviewLoopRoundsMax"\s*:\s*(-?\d+(?:\.\d+)?)/);
  if (maxRndMatch && Number(maxRndMatch[1]) > 3) {
    return `INV-LLM-07 violation: reviewLoopRoundsMax (${maxRndMatch[1]}) exceeds hard 3-round builder-reviewer cap`;
  }

  if (/"gateStatus"\s*:\s*"PASS"/i.test(text)) {
    const secMatch = text.match(/"securitySurvivalPct"\s*:\s*(-?\d+(?:\.\d+)?)/);
    const tier1Match = text.match(/"tier1ExpressOverheadX"\s*:\s*(-?\d+(?:\.\d+)?)/);
    const digestMatch = text.match(/"storeDigestTokens"\s*:\s*(-?\d+(?:\.\d+)?)/);
    if (secMatch && Number(secMatch[1]) < 100) {
      return `cannot mark crewBench gateStatus="PASS" when securitySurvivalPct (${secMatch[1]}) < 100`;
    }
    if (tier1Match && Number(tier1Match[1]) > 1.40) {
      return `cannot mark crewBench gateStatus="PASS" when tier1ExpressOverheadX (${tier1Match[1]}) > 1.40`;
    }
    if (digestMatch && Number(digestMatch[1]) > 800) {
      return `cannot mark crewBench gateStatus="PASS" when storeDigestTokens (${digestMatch[1]}) > 800`;
    }
  }

  return null;
}

function checkInboxPayload(tool, text) {
  const raw = String(text == null ? '' : text);
  if (raw.includes('\r')) {
    return '.rainmaker-inbox.jsonl must be LF-only (zero carriage-return \\r bytes)';
  }
  const violation = findSensitiveViolation(raw);
  if (violation) {
    return `.rainmaker-inbox.jsonl censorship violation (${violation}): secrets, URLs, IPs, emails, PII, CUI/PHI/PAN, internal hostnames, and local paths are strictly forbidden`;
  }
  const lines = raw.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (!line.trim()) continue;
    const bytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (bytes >= MAX_INBOX_LINE_BYTES) {
      return `.rainmaker-inbox.jsonl line ${idx + 1} (${bytes} bytes) violates strict < 4096 UTF-8 byte cap`;
    }
  }
  if (tool === 'Write') {
    return checkCrewStoreJson(raw, RAINMAKER_INBOX_FILE);
  }
  // On Edit/MultiEdit validate complete JSON objects if lines begin with '{'.
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return `.rainmaker-inbox.jsonl line ${idx + 1} must be a JSON object`;
        }
      } catch (err) {
        return `.rainmaker-inbox.jsonl invalid JSONL on line ${idx + 1}: ${err.message}`;
      }
    }
  }
  return null;
}

function findSiblingStoreBashTamper(normCmd, siblingStores) {
  if (!Array.isArray(siblingStores) || siblingStores.length === 0) return null;
  const sortedStores = [...siblingStores].sort((a, b) => b.length - a.length);
  const escapedList = sortedStores.map(escapeRegExp).join('|');
  const m = findShellMutationMatch(normCmd, `(?:${NON_DELIM}*\\/)?(?:${escapedList})`);
  if (!m) return null;
  const matchedStore = sortedStores.find((store) => m[0].includes(store)) || 'sibling store';
  return { store: matchedStore, line: lineOf(normCmd, m.index) };
}

function check(tool, input, level, env = process.env) {
  const activeEnv = env && typeof env === 'object' ? env : process.env;
  if (activeEnv.MEASUREUP_GUARD === '0') return null;
  if (level !== 'full' && level !== 'paranoid') return null;

  // 1. Immutable VIBES .ai-audit/ provenance & evidence protection.
  const vibes = findVibesTamper(tool, input);
  if (vibes) {
    return (
      `measureup blocked this ${tool}: it modifies or deletes an immutable VIBES provenance or evidence artifact (${vibes.where}, line ${vibes.line}). ` +
      'Files under .ai-audit/ (manifest.json, annotations.jsonl, blobs/, attestations/, incidents/, evidence/, audit.db) are strictly read-only audit records.'
    );
  }

  // 2. Crew Executive governance control plane (.crew.json) write protection.
  const crewControl = findCrewControlTamper(tool, input);
  if (crewControl) {
    return (
      `measureup blocked this ${tool}: .crew.json is the read-only Crew Executive governance control plane (${crewControl.where}, line ${crewControl.line}). ` +
      'Personas may read .crew.json but must never mutate or delete it.'
    );
  }

  const text = String(payload(tool, input) || '');
  const rawPath = extractFilePath(input);
  const normPath = normalizePosix(rawPath);
  const baseName = normPath ? path.posix.basename(normPath) : '';
  const where = tool === 'Bash' ? 'this command' : rawPath || 'this file';
  const strictMode = level === 'paranoid' || activeEnv.MEASUREUP_GATEKEEPER === '1';

  // 3. Anti-Memory-Poisoning Gate (Memory Write Authority) on $CREW_CONFIG_DIR memory paths.
  const poisoning = findMemoryPoisoning(tool, input, activeEnv);
  if (poisoning) {
    return (
      `measureup blocked this ${tool} [MEMORY_POISONING_BLOCKED]: untrusted external/event/cross-effort payload cannot directly mutate "${poisoning.bucket}" (${poisoning.where}, line ${poisoning.line}). ` +
      'Quarantine untrusted data or append a sanitized < 4096B LF-only proposal to .rainmaker-inbox.jsonl instead.'
    );
  }

  // 4. Hard Compliance Compartment Wall (CUI//, PHI:, ITAR, PCI PAN outside enclaves/).
  const compartment = findCompartmentBreach(tool, input, activeEnv);
  if (compartment) {
    return (
      `measureup blocked this ${tool} [COMPARTMENT_WALL_BLOCKED]: regulated marker (${compartment.marker}) cannot be written into ${compartment.scope} (${compartment.where}, line ${compartment.line}). ` +
      'Keep CUI/PHI/ITAR/PCI PAN data strictly inside $CREW_CONFIG_DIR/enclaves/<enclave-id>/.'
    );
  }

  // 5. Single-Owner Store Protection & Censorship (.measureup.json, all dynamic sibling stores, .rainmaker-inbox.jsonl).
  const siblingStores = resolveSiblingStores(activeEnv);
  const siblingStoreSet = new Set(siblingStores);

  if (FILE_MUTATION_TOOLS.has(tool) && baseName === MEASUREUP_FILE) {
    if (activeEnv.MEASUREUP_ROLE === 'worker') {
      return (
        `measureup blocked this ${tool} to .measureup.json: MEASUREUP_ROLE=worker agents cannot directly mutate .measureup.json (sole owner: Delta Dana / Delta Dave). ` +
        'Append a sanitized < 4096B LF-only proposal to .rainmaker-inbox.jsonl instead.'
      );
    }
    if (text) {
      const badLedger =
        tool === 'Write'
          ? checkMeasureupJson(text, { enforceStrictGates: strictMode })
          : checkMeasureupEditFragment(tool, input, text, strictMode);
      if (badLedger) {
        return `measureup blocked this ${tool} to .measureup.json: ${badLedger}.`;
      }
    }
  }

  if (tool === 'Bash' && text) {
    const normCmd = normalizeShellCommandPaths(text);
    if (activeEnv.MEASUREUP_ROLE === 'worker') {
      const mWorker = findShellMutationMatch(normCmd, '(?:[^\\s;&|"\'`]*\\/)?\\.measureup\\.json');
      if (mWorker) {
        return (
          `measureup blocked this Bash command targeting .measureup.json (line ${lineOf(normCmd, mWorker.index)}): MEASUREUP_ROLE=worker agents must append sanitized < 4096B LF-only proposals to .rainmaker-inbox.jsonl instead.`
        );
      }
    }
    const siblingBash = findSiblingStoreBashTamper(normCmd, siblingStores);
    if (siblingBash && activeEnv.MEASUREUP_ALLOW_PEER_WRITE !== '1') {
      return (
        `measureup blocked this Bash command targeting sibling single-owner Crew store ${siblingBash.store} (line ${siblingBash.line}): ` +
        'MeasureUp is strictly read-only on sibling Crew stores. Append to .rainmaker-inbox.jsonl or emit [MEASUREUP-METRIC] / [CREW-PUSHBACK] instead.'
      );
    }
  }

  if (FILE_MUTATION_TOOLS.has(tool) && siblingStoreSet.has(baseName)) {
    if (activeEnv.MEASUREUP_ALLOW_PEER_WRITE !== '1') {
      return (
        `measureup blocked this ${tool} to sibling single-owner Crew store ${baseName} (${where}): ` +
        'MeasureUp only writes .measureup.json. Append sanitized < 4096B LF-only proposals to .rainmaker-inbox.jsonl or emit [MEASUREUP-METRIC] / [CREW-PUSHBACK] instead.'
      );
    }
    if (text) {
      const badPeer =
        tool === 'Write'
          ? checkCrewStoreJson(text, baseName, { enforceStrictGates: strictMode })
          : findSensitiveViolation(text)
            ? `${baseName} censorship violation (${findSensitiveViolation(text)})`
            : null;
      if (badPeer) {
        return `measureup blocked this ${tool} to crew store (${baseName}): ${badPeer}.`;
      }
    }
  }

  if (FILE_MUTATION_TOOLS.has(tool) && baseName === RAINMAKER_INBOX_FILE && text) {
    const badInbox = checkInboxPayload(tool, text);
    if (badInbox) {
      return `measureup blocked this ${tool} to ${RAINMAKER_INBOX_FILE}: ${badInbox}.`;
    }
  }

  if (!text) return null;

  // 6. Hardcoded secrets (and generic literal credentials in paranoid / gatekeeper mode).
  const secret = findSecret(text, level, activeEnv);
  if (secret) {
    return (
      `measureup blocked this ${tool}: it contains a ${secret.kind} (${where}, line ${secret.line}). ` +
      'Secrets never go in code, commands, logs, memory stores, or .measureup.json. Read from the environment or secret store, or switch to /measureup lite if intentional.'
    );
  }

  // 7. Paranoid / gatekeeper unsafe shell & code bypasses.
  if (strictMode) {
    const unsafe = findUnsafe(text, tool === 'Bash' ? UNSAFE_SHELL : UNSAFE_CODE);
    if (unsafe) {
      return `measureup (paranoid) blocked this ${tool}: ${unsafe.kind} (${where}, line ${unsafe.line}).`;
    }
  }

  return null;
}

module.exports = {
  check,
  resolveSiblingStores,
  findSecret,
  findVibesTamper,
  findCrewControlTamper,
  findMemoryPoisoning,
  findCompartmentBreach,
  payload,
};

if (require.main === module) {
  (async () => {
    if (process.env.MEASUREUP_GUARD === '0') return;
    const input = await readInput();
    const _sid = input.session_id || input.sessionId || '';
    const _sDir = typeof stateDir === 'function' ? stateDir(process.env) : null;
    const _actRes = _act.resolveActivation('measureup', _sid, process.env, {
      personaStateDir: _sDir,
      defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
    });
    if (!_actRes.active) return;
    const reason = check(
      input.tool_name,
      input.tool_input,
      _actRes.level,
      process.env
    );
    if (reason) {
      const kind = reason.includes('VIBES')
        ? 'vibes-tamper'
        : reason.includes('.crew.json')
          ? 'crew-control-tamper'
          : reason.includes('MEMORY_POISONING_BLOCKED')
            ? 'memory-poisoning'
            : reason.includes('COMPARTMENT_WALL_BLOCKED')
              ? 'compartment-wall'
              : reason.includes('sibling single-owner') || reason.includes('MEASUREUP_ROLE=worker')
                ? 'single-owner-store'
                : reason.includes('.measureup.json') ||
                    reason.includes('.rainmaker-inbox.jsonl') ||
                    reason.includes('crew store')
                  ? 'ledger-gatekeeper'
                  : reason.includes('(paranoid)')
                    ? 'unsafe-op'
                    : 'secret';
      recordGuardBlock(input.session_id, kind, input.cwd || process.cwd());
      emitDeny(reason);
    }
  })().finally(() => setTimeout(() => process.exit(0), 0));
}
