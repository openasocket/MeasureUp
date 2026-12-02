'use strict';
const _act = require('./activation');
// PreToolUse gatekeeper guard for MeasureUp (Delta Dana / Delta Dave):
//   full:     blocks immutable VIBES .ai-audit/ tampering (including symlink realpath & ln -s source args),
//             .crew.json Executive control-plane writes (symlink-resolved), hardcoded secrets + GENERIC_SECRET,
//             UNSAFE_SHELL (curl|sh, TLS disable, chmod 777, git --no-verify), Codex apply_patch & Grok tools
//             (run_terminal_command, search_replace, create_file), single-owner Crew store violations
//             (MEASUREUP_ROLE=worker on .measureup.json and unauthorized writes to sibling Crew stores),
//             uncensored writes to .measureup.json / .rainmaker-inbox.jsonl / Crew stores (<4096B LF-only),
//             Anti-Memory-Poisoning Gate (Memory Write Authority) on $CREW_CONFIG_DIR memory buckets,
//             and Hard Compliance Compartment Wall (blocking CUI//, PHI:, ITAR, PCI PAN outside enclaves/).
//   paranoid: (or MEASUREUP_GATEKEEPER=1) additionally blocks marking underpowered or SRM-failing
//             experiments status="winner", approving below-floor unit economics, passing failing crewBench
//             gates, and unsafe code TLS-disable bypasses.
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

const FILE_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'write_file',
  'edit_file',
  'create_file',
  'search_replace',
  'apply_patch',
  'patch_file',
]);

const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'run_command',
  'run_terminal_command',
  'terminal',
  'exec_command',
  'shell_command',
]);

function normalizeTool(tool) {
  return String(tool || '').trim().toLowerCase();
}

function isFileTool(tool) {
  return FILE_TOOLS.has(normalizeTool(tool));
}

function isShellTool(tool) {
  return SHELL_TOOLS.has(normalizeTool(tool));
}

function isWriteLikeTool(tool) {
  const t = normalizeTool(tool);
  return t === 'write' || t === 'write_file' || t === 'create_file';
}

function isEditLikeTool(tool) {
  const t = normalizeTool(tool);
  return t === 'edit' || t === 'edit_file' || t === 'search_replace';
}

function isMultiEditTool(tool) {
  const t = normalizeTool(tool);
  return t === 'multiedit' || t === 'multi_edit';
}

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
const CREW_CONTROL_FILE = '.crew.json';
const YAML_UNTRUSTED_TIER_RE = /^\s*trustTier\s*:\s*['"]?untrusted['"]?\s*$/im;

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

function extractApplyPatchTargets(patchText) {
  const paths = [];
  const text = String(patchText || '');
  const re = /^\*\*\*\s+(?:Update File|Add File|Delete File|Move to):\s*(.+)$/gm;
  let m;
  while ((m = re.exec(text)) !== null) {
    const p = m[1].trim();
    if (p) paths.push(p);
  }
  return paths;
}

function extractFilePath(input) {
  const i = input || {};
  return String(
    i.file_path || i.filePath || i.notebook_path || i.notebookPath || i.path || i.Path || i.target_file || ''
  );
}

function extractFilePaths(tool, input) {
  const t = normalizeTool(tool);
  const i = input || {};
  if (t === 'apply_patch' || t === 'patch_file') {
    const rawPatch = String(i.patch ?? i.input ?? i.content ?? i.diff ?? '');
    const targets = extractApplyPatchTargets(rawPatch);
    const direct = extractFilePath(i);
    if (direct) targets.push(direct);
    return [...new Set(targets)];
  }
  const single = extractFilePath(i);
  return single ? [single] : [];
}

function normalizeSegment(seg) {
  return String(seg || '').replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase();
}

function normalizePosix(p, cwdPosix = '') {
  let cleaned = normalizeUnicode(String(p || '')).trim();
  if (!cleaned) return '';
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    cleaned = cleaned.slice(1, -1);
  }
  cleaned = cleaned.replace(/\\/g, '/');
  if (cwdPosix && !cleaned.startsWith('/') && !/^[A-Za-z]:\//.test(cleaned)) {
    return path.posix.normalize(path.posix.join(cwdPosix, cleaned));
  }
  return path.posix.normalize(cleaned);
}

/**
 * Resolves symlinks on existing files or nearest existing ancestor directories (`fs.realpathSync`)
 * so writing through a symlink pointing into `.ai-audit/**`, `.crew.json`, or protected stores cannot evade guards (`EL-01`).
 */
function resolveRealPathBestEffort(rawPath, cwd = process.cwd()) {
  const norm = normalizePosix(rawPath);
  if (!norm) return '';
  const abs = path.isAbsolute(norm) ? norm : path.resolve(cwd || process.cwd(), norm);
  try {
    return fs.realpathSync(abs).replace(/\\/g, '/');
  } catch {
    const suffix = [];
    let cur = abs;
    for (let depth = 0; depth < 32; depth += 1) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      suffix.unshift(path.basename(cur));
      cur = parent;
      try {
        const realParent = fs.realpathSync(cur);
        return path.join(realParent, ...suffix).replace(/\\/g, '/');
      } catch {
        continue;
      }
    }
    return abs.replace(/\\/g, '/');
  }
}

function hasPathSegment(p, targetSeg) {
  if (!p) return false;
  const target = String(targetSeg || '').toLowerCase();
  return String(p)
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .some((seg) => normalizeSegment(seg) === target);
}

function isProtectedTarget(rawPath, cwd, targetSeg) {
  const norm = normalizePosix(rawPath);
  if (hasPathSegment(norm, targetSeg)) return true;
  const real = resolveRealPathBestEffort(rawPath, cwd);
  return hasPathSegment(real, targetSeg);
}

function splitShellSegments(command) {
  const s = String(command || '');
  const segments = [];
  let cur = '';
  let quote = null;
  let esc = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    const next = s[i + 1];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") { cur += ch; esc = true; continue; }
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n') { if (cur.trim()) segments.push(cur.trim()); cur = ''; continue; }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === '|' && next !== '>') { if (cur.trim()) segments.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShell(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let esc = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (esc) { cur += ch; esc = false; continue; }
    if (ch === '\\' && quote !== "'") { esc = true; continue; }
    if (quote) { if (ch === quote) quote = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { tokens.push(cur); cur = ''; } continue; }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function extractShellMutatedPaths(command) {
  const targets = [];
  const raw = String(command || '');
  if (!raw.trim()) return targets;

  const redirRe = /(?:^|[^<])(?:\d+|&)?(?:>>?|>\||<>)\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g;
  let m;
  while ((m = redirRe.exec(raw)) !== null) {
    const t = m[1];
    if (t && !t.startsWith('&')) {
      targets.push({ op: 'redirect', raw: t, norm: normalizePosix(t), line: lineOf(raw, m.index) });
    }
  }

  let simCwd = '';
  for (const seg of splitShellSegments(raw)) {
    const tokens = tokenizeShell(seg);
    if (!tokens.length) continue;
    let idx = 0;
    while (idx < tokens.length) {
      const tk = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tk)) { idx += 1; continue; }
      if (tk === 'sudo' || tk === 'env' || tk === 'command' || tk === 'nohup') {
        idx += 1;
        while (idx < tokens.length && tokens[idx].startsWith('-')) idx += 1;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;
    const cmd = path.posix.basename(tokens[idx]).toLowerCase();
    const args = tokens.slice(idx + 1);

    if (cmd === 'cd' && args[0]) {
      simCwd = normalizePosix(args[0], simCwd);
      continue;
    }
    const pushTarget = (op, p) => {
      if (!p || p === '-' || p === '--') return;
      targets.push({ op, raw: p, norm: normalizePosix(p, simCwd), line: 1 });
    };

    if (['rm', 'unlink', 'shred', 'rmdir', 'touch', 'chmod', 'chown', 'chattr', 'sponge', 'tee'].includes(cmd)) {
      for (const a of args) if (!a.startsWith('-')) pushTarget(cmd, a);
    } else if (cmd === 'truncate') {
      for (let i = 0; i < args.length; i += 1) {
        if (['-s', '--size', '-r', '--reference'].includes(args[i])) { i += 1; continue; }
        if (!args[i].startsWith('-')) pushTarget('truncate', args[i]);
      }
    } else if (cmd === 'mv') {
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '-t' || args[i] === '--target-directory') { if (args[i + 1]) pushTarget('mv', args[i + 1]); i += 1; continue; }
        if (args[i].startsWith('--target-directory=')) { pushTarget('mv', args[i].slice('--target-directory='.length)); continue; }
        if (!args[i].startsWith('-')) pushTarget('mv', args[i]);
      }
    } else if (cmd === 'cp' || cmd === 'install' || cmd === 'ln') {
      const pos = [];
      let targetDir = null;
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === '-t' || args[i] === '--target-directory') { targetDir = args[i + 1] || null; i += 1; continue; }
        if (args[i].startsWith('--target-directory=')) { targetDir = args[i].slice('--target-directory='.length); continue; }
        if (!args[i].startsWith('-')) pos.push(args[i]);
      }
      if (targetDir) {
        pushTarget(cmd, targetDir);
        for (const src of pos) {
          if (cmd === 'ln') pushTarget('ln-source', src);
          pushTarget(cmd, path.posix.join(normalizePosix(targetDir, simCwd), path.posix.basename(normalizePosix(src))));
        }
      } else if (pos.length >= 2) {
        const dest = pos[pos.length - 1];
        pushTarget(cmd, dest);
        for (let i = 0; i < pos.length - 1; i += 1) {
          // EL-01: inspect `ln` / `ln -s` source args so symlinks pointing into `.ai-audit/` or `.crew.json` are blocked!
          if (cmd === 'ln') pushTarget('ln-source', pos[i]);
          pushTarget(cmd, path.posix.join(normalizePosix(dest, simCwd), path.posix.basename(normalizePosix(pos[i]))));
        }
      } else if (pos.length === 1) {
        pushTarget(cmd, pos[0]);
      }
    } else if (cmd === 'dd') {
      for (const a of args) if (a.startsWith('of=')) pushTarget('dd', a.slice(3));
    } else if (cmd === 'sed' || cmd === 'gsed') {
      if (args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a.startsWith('--in-place='))) {
        for (const a of args) {
          if (!a.startsWith('-') && a !== '' && (a.includes('/') || a.includes('.ai-audit') || a.endsWith('.json') || a.endsWith('.jsonl') || a.endsWith('.yaml'))) {
            pushTarget('sed -i', a);
          }
        }
      }
    } else if (cmd === 'perl' && args.some((a) => /^-[a-zA-Z]*i/.test(a))) {
      for (const a of args) if (!a.startsWith('-')) pushTarget('perl -i', a);
    } else if (cmd === 'git') {
      const sub = (args[0] || '').toLowerCase();
      if (['rm', 'mv', 'clean', 'checkout', 'restore'].includes(sub)) {
        for (const a of args.slice(1)) if (!a.startsWith('-')) pushTarget(`git ${sub}`, a);
      }
    } else if (['node', 'python', 'python3', 'ruby'].includes(cmd)) {
      if (/\b(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync|rmdirSync|renameSync|truncateSync|copyFileSync|symlinkSync|symlink|createWriteStream|os\.remove|os\.unlink|os\.symlink|shutil\.rmtree|Path\([^)]+\)\.write_|open\([^)]*['"][wax+])/i.test(seg)) {
        const quoted = seg.match(/["']([^"'\n]+)["']/g) || [];
        for (const q of quoted) {
          const inner = q.slice(1, -1);
          if (inner.includes('.ai-audit') || inner.includes('.crew.json') || inner.includes('memory/') || inner.includes('enclaves/') || inner.endsWith('.json') || inner.endsWith('.jsonl')) {
            pushTarget(`${cmd}-fs`, inner);
          }
        }
      }
    }
  }
  return targets;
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

// Detects mutating/destructive shell invocations targeting a given normalized path regex pattern.
function findShellMutationMatch(normCmd, targetPatternSrc) {
  const boundaryEnd = '(?=$|[\\s;&|"\'`])';
  const mutatingCmd = new RegExp(
    `\\b(?:rm|rmdir|unlink|mv|cp|ln|truncate|dd|shred|tee|chmod|chown|touch|install)\\b[^\\n;&|]*(?:^|[\\s"'=/:])${targetPatternSrc}${boundaryEnd}`,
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

function findVibesTamper(tool, input, cwd = process.cwd()) {
  const i = input || {};
  if (isShellTool(tool)) {
    const rawCmd = String(i.command ?? i.cmd ?? i.CommandLine ?? '');
    for (const hit of extractShellMutatedPaths(rawCmd)) {
      if (isProtectedTarget(hit.raw || hit.norm, cwd, '.ai-audit')) {
        return { where: 'this command', line: hit.line || 1 };
      }
    }
    const normCmd = normalizeShellCommandPaths(rawCmd);
    const m = findShellMutationMatch(normCmd, '(?:[^\\s;&|"\'`]*\\/)?\\.ai-audit(?:\\/[^\\s;&|"\'`]*)?');
    if (m) return { where: 'this command', line: lineOf(normCmd, m.index) };
    return null;
  }
  if (isFileTool(tool)) {
    for (const rawPath of extractFilePaths(tool, i)) {
      const norm = normalizePosix(rawPath);
      if (VIBES_PATH_RE.test(norm) || isProtectedTarget(rawPath, cwd, '.ai-audit')) {
        return { where: rawPath, line: 1 };
      }
    }
  }
  return null;
}

function findCrewControlTamper(tool, input, cwd = process.cwd()) {
  const i = input || {};
  if (isShellTool(tool)) {
    const rawCmd = String(i.command ?? i.cmd ?? i.CommandLine ?? '');
    for (const hit of extractShellMutatedPaths(rawCmd)) {
      if (isProtectedTarget(hit.raw || hit.norm, cwd, CREW_CONTROL_FILE)) {
        return { where: 'this command', line: hit.line || 1 };
      }
    }
    const normCmd = normalizeShellCommandPaths(rawCmd);
    const m = findShellMutationMatch(normCmd, '(?:[^\\s;&|"\'`]*\\/)?\\.crew\\.json');
    if (m) return { where: 'this command', line: lineOf(normCmd, m.index) };
    return null;
  }
  if (isFileTool(tool)) {
    for (const rawPath of extractFilePaths(tool, i)) {
      const norm = normalizePosix(rawPath);
      if (CREW_CONTROL_PATH_RE.test(norm) || isProtectedTarget(rawPath, cwd, CREW_CONTROL_FILE)) {
        return { where: rawPath, line: 1 };
      }
    }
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

function findMemoryPoisoning(tool, input, env = process.env, cwd = process.cwd()) {
  const i = input || {};
  const text = String(payload(tool, i) || '');
  if (!text) return null;

  const hasUntrusted =
    UNTRUSTED_PAYLOAD_RE.test(text) || YAML_UNTRUSTED_TIER_RE.test(text);
  if (!hasUntrusted) return null;

  if (isFileTool(tool)) {
    for (const rawPath of extractFilePaths(tool, i)) {
      const target =
        classifyMemoryTarget(rawPath, env) ||
        classifyMemoryTarget(resolveRealPathBestEffort(rawPath, cwd), env);
      if (target && target.isProtectedAuthorityBucket) {
        const m = UNTRUSTED_PAYLOAD_RE.exec(text) || YAML_UNTRUSTED_TIER_RE.exec(text);
        return {
          bucket: target.bucket,
          where: rawPath,
          line: m ? lineOf(text, m.index) : 1,
        };
      }
    }
    return null;
  }

  if (isShellTool(tool)) {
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

function findCompartmentBreach(tool, input, env = process.env, cwd = process.cwd()) {
  const i = input || {};
  const text = String(payload(tool, i) || '');
  if (!text) return null;
  const regulated = findRegulatedMarker(text);
  if (!regulated) return null;

  if (isFileTool(tool)) {
    for (const rawPath of extractFilePaths(tool, i)) {
      const norm = normalizePosix(rawPath);
      const real = resolveRealPathBestEffort(rawPath, cwd);
      if (/(?:^|\/)\.measureup\.json$/.test(norm) || /(?:^|\/)\.measureup\.json$/.test(real)) {
        return { marker: regulated.kind, where: rawPath, line: regulated.line, scope: '.measureup.json' };
      }
      const target = classifyMemoryTarget(rawPath, env) || classifyMemoryTarget(real, env);
      if (target && target.isCommercialMemoryPath) {
        return {
          marker: regulated.kind,
          where: rawPath,
          line: regulated.line,
          scope: 'commercial $CREW_CONFIG_DIR/memory/',
        };
      }
    }
    return null;
  }

  if (isShellTool(tool)) {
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
  // EL-04: GENERIC_SECRET active at default `full` level (and paranoid/gatekeeper), not hidden behind paranoid.
  const checkGeneric =
    level === 'full' ||
    level === 'paranoid' ||
    level === undefined ||
    (env && env.MEASUREUP_GATEKEEPER === '1');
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
    if (checkGeneric) {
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
  switch (normalizeTool(tool)) {
    case 'write':
    case 'write_file':
    case 'create_file':
      return i.content ?? i.Content ?? '';
    case 'edit':
    case 'edit_file':
    case 'search_replace':
      return i.new_string ?? i.newString ?? i.replacement ?? i.Replacement ?? i.new_str ?? '';
    case 'multiedit':
    case 'multi_edit':
      return (i.edits || []).map((e) => e && (e.new_string ?? e.newString ?? e.replacement)).join('\n');
    case 'notebookedit':
    case 'notebook_edit':
      return i.new_source ?? i.newSource ?? i.content ?? '';
    case 'apply_patch':
    case 'patch_file': {
      const raw = String(i.patch ?? i.input ?? i.content ?? i.diff ?? '');
      // Inspect added lines only so existing context lines don't false-positive on old secrets
      return raw
        .split('\n')
        .filter((l) => l.startsWith('+') && !l.startsWith('+++'))
        .map((l) => l.slice(1))
        .join('\n');
    }
    case 'bash':
    case 'shell':
    case 'run_command':
    case 'run_terminal_command':
    case 'terminal':
    case 'exec_command':
    case 'shell_command':
      return i.command ?? i.cmd ?? i.CommandLine ?? '';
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
      if (isEditLikeTool(tool) && typeof input.old_string === 'string' && simulated.includes(input.old_string)) {
        simulated = simulated.replace(input.old_string, String(input.new_string ?? input.newString ?? input.replacement ?? input.new_str ?? ''));
        applied = true;
      } else if (isMultiEditTool(tool) && Array.isArray(input.edits) && input.edits.length > 0) {
        let allApplied = true;
        for (const e of input.edits) {
          if (e && typeof e.old_string === 'string' && simulated.includes(e.old_string)) {
            simulated = simulated.replace(e.old_string, String(e.new_string ?? e.newString ?? e.replacement ?? ''));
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
  if (isWriteLikeTool(tool)) {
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

function findSiblingStoreBashTamper(rawCmd, normCmd, siblingStores, cwd = process.cwd()) {
  if (!Array.isArray(siblingStores) || siblingStores.length === 0) return null;
  const siblingSet = new Set(siblingStores);
  for (const hit of extractShellMutatedPaths(rawCmd)) {
    const rawBase = hit.norm ? path.posix.basename(hit.norm) : '';
    const realPath = resolveRealPathBestEffort(hit.raw || hit.norm, cwd);
    const realBase = realPath ? path.posix.basename(realPath) : '';
    if (siblingSet.has(rawBase)) return { store: rawBase, line: hit.line || 1 };
    if (siblingSet.has(realBase)) return { store: realBase, line: hit.line || 1 };
  }
  const sortedStores = [...siblingStores].sort((a, b) => b.length - a.length);
  const escapedList = sortedStores.map(escapeRegExp).join('|');
  const m = findShellMutationMatch(normCmd, `(?:${NON_DELIM}*\\/)?(?:${escapedList})`);
  if (!m) return null;
  const matchedStore = sortedStores.find((store) => m[0].includes(store)) || 'sibling store';
  return { store: matchedStore, line: lineOf(normCmd, m.index) };
}

function check(tool, input, level, env = process.env, options = {}) {
  const activeEnv = env && typeof env === 'object' ? env : process.env;
  if (activeEnv.MEASUREUP_GUARD === '0') return null;
  if (level !== 'full' && level !== 'paranoid') return null;

  const cwd = (options && options.cwd) || (input && input.cwd) || process.cwd();

  // 1. Immutable VIBES .ai-audit/ provenance & evidence protection (including symlink realpath & ln -s source args).
  const vibes = findVibesTamper(tool, input, cwd);
  if (vibes) {
    return (
      `measureup blocked this ${tool}: it modifies or deletes an immutable VIBES provenance or evidence artifact (${vibes.where}, line ${vibes.line}). ` +
      'Files under .ai-audit/ (manifest.json, annotations.jsonl, blobs/, attestations/, incidents/, evidence/, audit.db) are strictly read-only audit records.'
    );
  }

  // 2. Crew Executive governance control plane (.crew.json) write protection (symlink-resolved).
  const crewControl = findCrewControlTamper(tool, input, cwd);
  if (crewControl) {
    return (
      `measureup blocked this ${tool}: .crew.json is the read-only Crew Executive governance control plane (${crewControl.where}, line ${crewControl.line}). ` +
      'Personas may read .crew.json but must never mutate or delete it.'
    );
  }

  const text = String(payload(tool, input) || '');
  const filePaths = isFileTool(tool) ? extractFilePaths(tool, input) : [];
  const rawPath = filePaths[0] || extractFilePath(input);
  const where = isShellTool(tool) ? 'this command' : rawPath || 'this file';
  const strictMode = level === 'paranoid' || activeEnv.MEASUREUP_GATEKEEPER === '1';

  // 3. Anti-Memory-Poisoning Gate (Memory Write Authority) on $CREW_CONFIG_DIR memory paths.
  const poisoning = findMemoryPoisoning(tool, input, activeEnv, cwd);
  if (poisoning) {
    return (
      `measureup blocked this ${tool} [MEMORY_POISONING_BLOCKED]: untrusted external/event/cross-effort payload cannot directly mutate "${poisoning.bucket}" (${poisoning.where}, line ${poisoning.line}). ` +
      'Quarantine untrusted data or append a sanitized < 4096B LF-only proposal to .rainmaker-inbox.jsonl instead.'
    );
  }

  // 4. Hard Compliance Compartment Wall (CUI//, PHI:, ITAR, PCI PAN outside enclaves/).
  const compartment = findCompartmentBreach(tool, input, activeEnv, cwd);
  if (compartment) {
    return (
      `measureup blocked this ${tool} [COMPARTMENT_WALL_BLOCKED]: regulated marker (${compartment.marker}) cannot be written into ${compartment.scope} (${compartment.where}, line ${compartment.line}). ` +
      'Keep CUI/PHI/ITAR/PCI PAN data strictly inside $CREW_CONFIG_DIR/enclaves/<enclave-id>/.'
    );
  }

  // 5. Single-Owner Store Protection & Censorship (.measureup.json, all dynamic sibling stores, .rainmaker-inbox.jsonl).
  const siblingStores = resolveSiblingStores(activeEnv);
  const siblingStoreSet = new Set(siblingStores);

  if (isFileTool(tool)) {
    for (const fp of filePaths) {
      const normFp = normalizePosix(fp);
      const realFp = resolveRealPathBestEffort(fp, cwd);
      const baseNames = new Set(
        [normFp ? path.posix.basename(normFp) : '', realFp ? path.posix.basename(realFp) : ''].filter(Boolean)
      );

      if (baseNames.has(MEASUREUP_FILE)) {
        if (activeEnv.MEASUREUP_ROLE === 'worker') {
          return (
            `measureup blocked this ${tool} to .measureup.json: MEASUREUP_ROLE=worker agents cannot directly mutate .measureup.json (sole owner: Delta Dana / Delta Dave). ` +
            'Append a sanitized < 4096B LF-only proposal to .rainmaker-inbox.jsonl instead.'
          );
        }
        if (text) {
          const badLedger = isWriteLikeTool(tool)
            ? checkMeasureupJson(text, { enforceStrictGates: strictMode })
            : checkMeasureupEditFragment(tool, input, text, strictMode);
          if (badLedger) {
            return `measureup blocked this ${tool} to .measureup.json: ${badLedger}.`;
          }
        }
      }

      for (const bn of baseNames) {
        if (siblingStoreSet.has(bn)) {
          if (activeEnv.MEASUREUP_ALLOW_PEER_WRITE !== '1') {
            return (
              `measureup blocked this ${tool} to sibling single-owner Crew store ${bn} (${fp || where}): ` +
              'MeasureUp only writes .measureup.json. Append sanitized < 4096B LF-only proposals to .rainmaker-inbox.jsonl or emit [MEASUREUP-METRIC] / [CREW-PUSHBACK] instead.'
            );
          }
          if (text) {
            const badPeer = isWriteLikeTool(tool)
              ? checkCrewStoreJson(text, bn, { enforceStrictGates: strictMode })
              : findSensitiveViolation(text)
                ? `${bn} censorship violation (${findSensitiveViolation(text)})`
                : null;
            if (badPeer) {
              return `measureup blocked this ${tool} to crew store (${bn}): ${badPeer}.`;
            }
          }
        }
      }

      if (baseNames.has(RAINMAKER_INBOX_FILE) && text) {
        const badInbox = checkInboxPayload(tool, text);
        if (badInbox) {
          return `measureup blocked this ${tool} to ${RAINMAKER_INBOX_FILE}: ${badInbox}.`;
        }
      }
    }
  }

  if (isShellTool(tool) && text) {
    const normCmd = normalizeShellCommandPaths(text);
    if (activeEnv.MEASUREUP_ROLE === 'worker') {
      const workerMutated = extractShellMutatedPaths(text).some((hit) =>
        isProtectedTarget(hit.raw || hit.norm, cwd, MEASUREUP_FILE)
      );
      const mWorker = findShellMutationMatch(normCmd, '(?:[^\\s;&|"\'`]*\\/)?\\.measureup\\.json');
      if (workerMutated || mWorker) {
        const line = mWorker ? lineOf(normCmd, mWorker.index) : 1;
        return (
          `measureup blocked this ${tool} command targeting .measureup.json (line ${line}): MEASUREUP_ROLE=worker agents must append sanitized < 4096B LF-only proposals to .rainmaker-inbox.jsonl instead.`
        );
      }
    }
    const siblingBash = findSiblingStoreBashTamper(text, normCmd, siblingStores, cwd);
    if (siblingBash && activeEnv.MEASUREUP_ALLOW_PEER_WRITE !== '1') {
      return (
        `measureup blocked this ${tool} command targeting sibling single-owner Crew store ${siblingBash.store} (line ${siblingBash.line}): ` +
        'MeasureUp is strictly read-only on sibling Crew stores. Append to .rainmaker-inbox.jsonl or emit [MEASUREUP-METRIC] / [CREW-PUSHBACK] instead.'
      );
    }
  }

  if (!text) return null;

  // 6. Hardcoded secrets + GENERIC_SECRET at default `full` level (EL-04).
  const secret = findSecret(text, level, activeEnv);
  if (secret) {
    return (
      `measureup blocked this ${tool}: it contains a ${secret.kind} (${where}, line ${secret.line}). ` +
      'Secrets never go in code, commands, logs, memory stores, or .measureup.json. Read from the environment or secret store, or switch to /measureup lite if intentional.'
    );
  }

  // 7. UNSAFE_SHELL active at default `full` level (EL-04); UNSAFE_CODE in paranoid / gatekeeper mode.
  if (isShellTool(tool)) {
    const unsafeShell = findUnsafe(text, UNSAFE_SHELL);
    if (unsafeShell) {
      return `measureup blocked this ${tool}: ${unsafeShell.kind} (${where}, line ${unsafeShell.line}).`;
    }
  } else if (strictMode) {
    const unsafeCode = findUnsafe(text, UNSAFE_CODE);
    if (unsafeCode) {
      return `measureup (paranoid) blocked this ${tool}: ${unsafeCode.kind} (${where}, line ${unsafeCode.line}).`;
    }
  }

  return null;
}

module.exports = {
  FILE_TOOLS,
  SHELL_TOOLS,
  check,
  resolveSiblingStores,
  extractApplyPatchTargets,
  extractFilePaths,
  extractShellMutatedPaths,
  resolveRealPathBestEffort,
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
      process.env,
      { cwd: input.cwd || process.cwd() }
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
                  : reason.includes('(paranoid)') ||
                      UNSAFE_SHELL.some(([k]) => reason.includes(k)) ||
                      UNSAFE_CODE.some(([k]) => reason.includes(k))
                    ? 'unsafe-op'
                    : 'secret';
      recordGuardBlock(input.session_id, kind, input.cwd || process.cwd());
      emitDeny(reason);
    }
  })().finally(() => setTimeout(() => process.exit(0), 0));
}
