'use strict';
const _act = require('./activation');
// UserPromptSubmit router for MeasureUp (Delta Dana / Delta Dave):
//   - /measureup, /delta, /dana, /dave, $measureup, @measureup, "stop measureup"
//   - /measureup-track, /measureup-experiment, /measureup-economics, /measureup-report, /measureup-memory
//   - Levels: lite | full | paranoid | ultra | off
//   - Personas: persona dana|dave (and direct /dana, /dave)
//   - Store & analytics: northstar, margin-floor, track, experiment, economics, compression, bench, report, crew, share [on|off]
//   - Unified $CREW_CONFIG_DIR Memory Inspector: inspect | pin | edit | forget | reset confirm [bucket]

const {
  readInput,
  readLevel,
  writeLevel,
  readPersona,
  writePersona,
  normalizeLevel,
  normalizePersona,
  personaLabel,
  emitContext,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
  resolveToolingState,
  formatToolingDirective,
  stateDir,
  defaultLevel,
} = require('./lib');
const {
  readLedger,
  writeLedger,
  readVibesPrismMetrics,
  formatCrewContext,
  formatLedgerContext,
  formatMetricEnvelope,
  formatMorningBrief,
} = require('./ledger');
const {
  MEMORY_BUCKETS,
  inspectMemory,
  pinMemory,
  editMemory,
  forgetMemory,
  resetMemory,
} = require('./memory');

function parseMemoryArgs(rawArgs) {
  const trimmed = String(rawArgs || '').trim();
  if (!trimmed) {
    return { action: 'memory', op: 'inspect' };
  }
  const tokens = trimmed.split(/\s+/);
  const op = tokens[0].toLowerCase();

  if (op === 'inspect' || op === 'status' || op === 'list') {
    return { action: 'memory', op: 'inspect' };
  }
  if (op === 'pin') {
    const bucket = (tokens[1] || '').toLowerCase();
    const id = tokens[2] || '';
    const toggleRaw = (tokens[3] || 'on').toLowerCase();
    const pinned = !(toggleRaw === 'off' || toggleRaw === 'false' || toggleRaw === '0' || toggleRaw === 'unpin');
    return { action: 'memory', op: 'pin', bucket, id, pinned };
  }
  if (op === 'edit') {
    const bucket = (tokens[1] || '').toLowerCase();
    const id = tokens[2] || '';
    const m = trimmed.match(/^edit\s+\S+\s+\S+\s+([\s\S]+)$/i);
    const text = m ? m[1].trim() : '';
    return { action: 'memory', op: 'edit', bucket, id, text };
  }
  if (op === 'forget' || op === 'delete' || op === 'rm') {
    const bucket = (tokens[1] || '').toLowerCase();
    const id = tokens[2] || '';
    return { action: 'memory', op: 'forget', bucket, id };
  }
  if (op === 'reset') {
    const second = (tokens[1] || '').toLowerCase();
    if (second === 'confirm') {
      const bucket = (tokens[2] || '').toLowerCase();
      return { action: 'memory', op: 'reset', confirm: true, bucket };
    }
    return { action: 'memory', op: 'reset', confirm: false, bucket: second };
  }
  return { action: 'memory', op: 'unknown', raw: trimmed };
}

function parseCommand(prompt) {
  const raw = String(prompt || '').trim();
  if (!raw) return null;
  const p = raw.toLowerCase();

  if (/^(?:stop measureup|measureup off|stop delta|delta off)\b/.test(p)) {
    return 'off';
  }

  // Dedicated branch & inspector slash/dollar/at commands.
  const branchMatch = raw.match(
    /^[/@$](?:measureup(?::measureup)?|delta|dana|dave)-(track|experiment|economics|report|memory)(?:\s+([\s\S]+))?$/i
  );
  if (branchMatch) {
    const branch = branchMatch[1].toLowerCase();
    const rest = (branchMatch[2] || '').trim();
    if (branch === 'memory') return parseMemoryArgs(rest);
    return { action: branch, value: rest };
  }

  // Direct alter-ego switches: /dana or /dave with no trailing subcommand.
  if (/^[/@$]dana(?:\s*)$/i.test(raw)) return { action: 'persona', value: 'dana' };
  if (/^[/@$]dave(?:\s*)$/i.test(raw)) return { action: 'persona', value: 'dave' };

  const m = raw.match(
    /^[/@$](?:measureup(?::measureup)?|delta|dana|dave)(?:\s+([\s\S]+))?$/i
  );
  if (!m) return null;
  if (!m[1]) return 'on';

  const rest = m[1].trim();
  const tokens = rest.split(/\s+/);
  const sub = tokens[0].toLowerCase();
  const tail = rest.slice(tokens[0].length).trim();

  if (sub === 'memory') {
    return parseMemoryArgs(tail);
  }

  if (tokens.length === 1) {
    if (sub === 'on' || sub === 'enable') return 'on';
    if (sub === 'disable') return 'off';
    if (sub === 'status') return { action: 'status' };
    const lvl = normalizeLevel(sub);
    if (lvl) return lvl;
    const per = normalizePersona(sub);
    if (per) return { action: 'persona', value: per };
    if (sub === 'persona') return { action: 'persona', value: '' };
    if (sub === 'northstar') return { action: 'northstar', value: '' };
    if (sub === 'margin-floor' || sub === 'marginfloor' || sub === 'margin') {
      return { action: 'margin-floor', value: '' };
    }
    if (sub === 'track') return { action: 'track', value: '' };
    if (sub === 'experiment') return { action: 'experiment', value: '' };
    if (sub === 'economics') return { action: 'economics', value: '' };
    if (sub === 'compression') return { action: 'compression', value: '' };
    if (sub === 'bench') return { action: 'bench', value: '' };
    if (sub === 'brief') return { action: 'brief', value: '' };
    if (sub === 'report') return { action: 'report', value: '' };
    if (sub === 'crew') return { action: 'crew' };
    if (sub === 'share') return { action: 'share', value: '' };
    return 'unknown';
  }

  if (sub === 'persona') {
    const per = normalizePersona(tokens[1]);
    return per ? { action: 'persona', value: per } : 'unknown';
  }
  if (sub === 'northstar') return { action: 'northstar', value: tail };
  if (sub === 'margin-floor' || sub === 'marginfloor' || sub === 'margin') {
    return { action: 'margin-floor', value: tail };
  }
  if (sub === 'track') return { action: 'track', value: tail };
  if (sub === 'experiment') return { action: 'experiment', value: tail };
  if (sub === 'economics') return { action: 'economics', value: tail };
  if (sub === 'compression') return { action: 'compression', value: tail };
  if (sub === 'bench') return { action: 'bench', value: tail };
  if (sub === 'brief') return { action: 'brief', value: tail };
  if (sub === 'report') return { action: 'report', value: tail };
  if (sub === 'crew') return { action: 'crew' };
  if (sub === 'share') {
    const mode = tokens[1].toLowerCase();
    return mode === 'on' || mode === 'off' ? { action: 'share', value: mode } : 'unknown';
  }

  const _lvlHead = normalizeLevel(sub);
  if (_lvlHead && _lvlHead !== 'off' && tokens.length >= 2) {
    return { action: 'oneshot', level: _lvlHead, prompt: rest.slice(tokens[0].length).trim() };
  }
  if (tokens.length >= 2) {
    return { action: 'oneshot', prompt: rest };
  }
  return 'unknown';
}

function handleMemoryCommand(cmd, cwd, env = process.env) {
  const cfg = readLedger(cwd, env);
  const enclave = (cfg && cfg.enclavePosture) || 'commercial';
  const memOpts = { env, enclave };

  try {
    if (cmd.op === 'inspect') {
      const info = inspectMemory(memOpts);
      const countLine =
        `preferences=${info.counts.preferences}, insights=${info.counts.insights} (${info.counts.activeInsights} active), ` +
        `learned-skills=${info.counts['learned-skills']}, dead-ends=${info.counts['dead-ends']}, ` +
        `causalGraph=${info.counts.causalGraph}, grpoSignals=${info.counts.grpoSignals}, pinned=${info.pinnedCount}`;
      const sample =
        info.summaries.length > 0
          ? info.summaries.slice(0, 12).join('\n')
          : '(no memories stored yet in this compartment)';
      return (
        `MEASUREUP Unified $CREW_CONFIG_DIR Memory Inspector [enclave=${info.enclave} | root=${info.crewConfigDir}]:\n` +
        `Counts: ${countLine}\n` +
        `${sample}\n` +
        'Controls: /measureup-memory inspect | pin <bucket> <id> [on|off] | edit <bucket> <id> <new-summary> | forget <bucket> <id> | reset confirm [bucket]'
      );
    }

    if (cmd.op === 'pin') {
      if (!cmd.bucket || !cmd.id) {
        return `MEASUREUP Memory pin usage: /measureup-memory pin <${MEMORY_BUCKETS.join('|')}> <id> [on|off]`;
      }
      const res = pinMemory(cmd.bucket, cmd.id, cmd.pinned, memOpts);
      if (!res.updated) {
        return `MEASUREUP Memory pin: entry "${cmd.id}" not found in bucket "${cmd.bucket}" (enclave=${enclave}).`;
      }
      return `MEASUREUP Memory ${res.pinned ? 'pinned' : 'unpinned'}: [${res.bucket}] ${res.id} (enclave=${enclave}). Confirm in one short line.`;
    }

    if (cmd.op === 'edit') {
      if (!cmd.bucket || !cmd.id || !cmd.text) {
        return `MEASUREUP Memory edit usage: /measureup-memory edit <${MEMORY_BUCKETS.join('|')}> <id> <new-summary>`;
      }
      const res = editMemory(cmd.bucket, cmd.id, { summary: cmd.text }, memOpts);
      if (!res.updated) {
        return `MEASUREUP Memory edit: entry "${cmd.id}" not found in bucket "${cmd.bucket}" (enclave=${enclave}).`;
      }
      return `MEASUREUP Memory updated: [${res.bucket}] ${res.id} -> "${res.record.summary}" (enclave=${enclave}). Confirm in one short line.`;
    }

    if (cmd.op === 'forget') {
      if (!cmd.bucket || !cmd.id) {
        return `MEASUREUP Memory forget usage: /measureup-memory forget <${MEMORY_BUCKETS.join('|')}> <id>`;
      }
      const res = forgetMemory(cmd.bucket, cmd.id, memOpts);
      if (!res.removed) {
        return `MEASUREUP Memory forget: entry "${cmd.id}" not found in bucket "${cmd.bucket}" (enclave=${enclave}).`;
      }
      return `MEASUREUP Memory forgotten: removed [${res.bucket}] ${res.id} from enclave=${enclave}. Confirm in one short line.`;
    }

    if (cmd.op === 'reset') {
      const res = resetMemory(
        { confirm: Boolean(cmd.confirm), bucket: cmd.bucket || undefined, enclave },
        memOpts
      );
      if (!res.reset) {
        return `MEASUREUP Memory reset blocked (${res.code || 'CONFIRM_REQUIRED'}): pass explicit confirmation via /measureup-memory reset confirm [bucket].`;
      }
      return `MEASUREUP Memory reset complete (enclave=${res.enclave}): cleared [${res.clearedBuckets.join(', ')}], removed ${res.removedEntries} entries. Confirm in one short line.`;
    }

    return 'MEASUREUP Memory Inspector: unknown operation. Use inspect, pin <bucket> <id> [on|off], edit <bucket> <id> <new-summary>, forget <bucket> <id>, or reset confirm [bucket].';
  } catch (err) {
    return `MEASUREUP Memory error (${err.code || 'ERROR'}): ${err.message}`;
  }
}

function handleSubcommand(cmd, cwd = process.cwd(), env = process.env) {
  if (!cmd || typeof cmd !== 'object') return '';

  if (cmd.action === 'memory') {
    return handleMemoryCommand(cmd, cwd, env);
  }

  const ensembleInfo = detectCrewEnsemble('measureup', cwd, env);
  const digestOpts = { isEnsembleLeader: ensembleInfo.isEnsembleLeader };

  if (cmd.action === 'persona') {
    const cfg = readLedger(cwd, env);
    if (!cmd.value) {
      const cur = (cfg && cfg.persona) || 'dana';
      return `MEASUREUP persona is currently ${personaLabel(cur)}. Toggle with /measureup persona dana|dave (or /dana, /dave). Confirm in one short line.`;
    }
    const saved = writeLedger(cwd, { persona: cmd.value }, env);
    return `MEASUREUP persona switched to ${personaLabel(saved.persona)} (${saved.shared ? '.measureup.json, shared' : 'local'}). Confirm in one short line.\n\n${formatLedgerContext(cwd, env, digestOpts)}`;
  }

  if (cmd.action === 'northstar') {
    if (!cmd.value) {
      const cfg = readLedger(cwd, env);
      const cur = (cfg && cfg.northStarMetric) || 'unset';
      return `MEASUREUP northStarMetric: ${cur}. Set with /measureup northstar <decision-linked metric>. Confirm in one short line.`;
    }
    const saved = writeLedger(cwd, { northStarMetric: cmd.value }, env);
    return `MEASUREUP northStarMetric saved (${saved.shared ? '.measureup.json, shared' : 'local'}): "${saved.northStarMetric}". Confirm in one short line.\n\n${formatLedgerContext(cwd, env, digestOpts)}`;
  }

  if (cmd.action === 'margin-floor') {
    const cfg = readLedger(cwd, env);
    if (!cmd.value) {
      const floor = cfg && Number.isFinite(Number(cfg.marginFloorPct)) ? Number(cfg.marginFloorPct) : 70.0;
      return `MEASUREUP gross margin floor: ${floor.toFixed(1)}%. Set with /measureup margin-floor <pct>. Confirm in one short line.`;
    }
    const parsedNum = Number(String(cmd.value).replace(/[^0-9.-]/g, ''));
    if (!Number.isFinite(parsedNum) || parsedNum < 0 || parsedNum > 100) {
      return `MEASUREUP margin-floor rejected "${cmd.value}": expected a percentage between 0 and 100.`;
    }
    const saved = writeLedger(cwd, { marginFloorPct: parsedNum }, env);
    return `MEASUREUP gross margin floor saved: ${saved.marginFloorPct.toFixed(1)}% (${saved.shared ? '.measureup.json, shared' : 'local'}). Confirm in one short line.\n\n${formatLedgerContext(cwd, env, digestOpts)}`;
  }

  if (cmd.action === 'track') {
    const cfg = readLedger(cwd, env);
    const events = (cfg && Array.isArray(cfg.events)) ? cfg.events : [];
    const verified = events.filter((e) => e.verified && e.piiScrubbed).length;
    const focus = cmd.value ? ` Focus: ${cmd.value}.` : '';
    return (
      `MEASUREUP Instrumented-Clean Audit:${focus}\n` +
      `Tracked events: ${events.length} (${verified} verified + piiScrubbed). Require explicit name, schemaVersion, idempotencyKey, deduplicated firing path, and zero PII/CUI/PHI/PAN.\n\n` +
      formatLedgerContext(cwd, env, digestOpts)
    );
  }

  if (cmd.action === 'experiment') {
    const cfg = readLedger(cwd, env);
    const exps = (cfg && Array.isArray(cfg.experiments)) ? cfg.experiments : [];
    const summary = exps.length
      ? exps
          .slice(0, 5)
          .map((e) => `- ${e.id}: status=${e.status}, srm=${e.srmPassed ? 'PASS' : 'FAIL'}(p=${e.srmPValue}), power=${e.powerMet ? 'PASS' : 'LOW'}(${e.controlN}/${e.treatmentN} vs ${e.requiredPerArm}), lift=${e.liftPct}%`)
          .join('\n')
      : '- No experiments recorded in .measureup.json yet.';
    const focus = cmd.value ? ` Focus: ${cmd.value}.` : '';
    return (
      `MEASUREUP Statistically-Honest Experiment Ledger:${focus}\n${summary}\n` +
      'Enforce pre-registered hypothesis, MDE sample size, SRM p >= 0.01, 95% CI, and paired median + IQR variance.\n\n' +
      formatLedgerContext(cwd, env, digestOpts)
    );
  }

  if (cmd.action === 'economics') {
    const cfg = readLedger(cwd, env);
    const ue = (cfg && cfg.unitEconomics) || {};
    const floor = (cfg && cfg.marginFloorPct) ?? 70.0;
    const vibes = readVibesPrismMetrics(cwd);
    const focus = cmd.value ? ` Focus: ${cmd.value}.` : '';
    const cfPct = ((Number(ue.crossFamilyDefectCatchRate) || 0) * 100).toFixed(1);
    return (
      `MEASUREUP Margin-Positive Unit Economics:${focus}\n` +
      `Revenue/unit: $${Number(ue.revenuePerUnitUsd || 0).toFixed(2)} · LLM COGS: $${Number(ue.llmCogsPerUnitUsd || 0).toFixed(2)} · Cloud COGS: $${Number(ue.cloudCogsPerUnitUsd || 0).toFixed(2)} · Gross Margin: ${Number(ue.grossMarginPct || 0).toFixed(2)}% (floor ${Number(floor).toFixed(1)}%, ${ue.marginPositive ? 'PASS' : 'BELOW-FLOOR'})\n` +
      `Control Plane & Review: localControlPlaneTokens=${ue.localControlPlaneTokens ?? 0} ($0.00) · estimatedHarnessTokensSaved=${ue.estimatedHarnessTokensSaved ?? 0} · crossFamilyDefectCatchRate=${cfPct}% · INV-LLM-07[reslices=${ue.watchdogReslices ?? 0}, maxRounds=${ue.reviewLoopRoundsMax ?? 0}/3, escalations=${ue.reviewLoopEscalations ?? 0}]\n` +
      `Verified Value: VV/$=${ue.vvPerDollar ?? 0}, VV/1Mtok=${ue.vvPerMillionTokens ?? 0}` +
      (vibes.present ? ` · VIBES PRISM (ro): ${vibes.verified}/${vibes.entries} verified, ${vibes.tokens_total} tok, $${vibes.cost_usd}` : '') +
      `\n\n${formatLedgerContext(cwd, env, digestOpts)}`
    );
  }

  if (cmd.action === 'compression') {
    const cfg = readLedger(cwd, env);
    const items = (cfg && Array.isArray(cfg.domainCraftCompression)) ? cfg.domainCraftCompression : [];
    const rows = items.length
      ? items
          .slice(0, 6)
          .map(
            (d) =>
              `- ${d.tool}: ${d.compressionPct}% (${d.rawBytesAnalyzed}B -> ${d.tokensEmitted}/${d.maxStdoutTokens} tok), drill-down=${d.drilldownRatePct}% (${d.overCompressed ? 'OVER-COMPRESSED >40%' : 'ok'}), INV-DC-03 audit=${d.auditSampleRatePct}%`
          )
          .join('\n')
      : '- No DomainCraft compression metrics recorded in .measureup.json yet.';
    const focus = cmd.value ? ` Focus: ${cmd.value}.` : '';
    return `MEASUREUP DomainCraft Zero-Noise Compression Telemetry:${focus}\n${rows}\n\n${formatLedgerContext(cwd, env, digestOpts)}`;
  }

  if (cmd.action === 'bench') {
    const cfg = readLedger(cwd, env);
    const cb = (cfg && cfg.crewBench) || {};
    const focus = cmd.value ? ` Focus: ${cmd.value}.` : '';
    return (
      `MEASUREUP crew-bench 5-Gate CI/CD Ledger:${focus}\n` +
      `Gate: ${cb.gateStatus || 'PENDING'} · Runs/Arm: ${cb.runsPerArm ?? 0} · Security: ${cb.securitySurvivalPct ?? 100}% (req 100%) · First-Pass: ${cb.firstPassShipRatePct ?? 0}% · Tier 1 Overhead: ${cb.tier1ExpressOverheadX ?? 1}x (<= 1.40x) · $/Ship: $${cb.costPerVerifiedShipUsd ?? 0} · Store Digest: ${cb.storeDigestTokens ?? 0} tok (<= 800)\n\n` +
      formatLedgerContext(cwd, env, digestOpts)
    );
  }

  if (cmd.action === 'brief' || (cmd.action === 'report' && /^brief\b/i.test(String(cmd.value || '').trim()))) {
    const cfg = readLedger(cwd, env);
    const ue = (cfg && cfg.unitEconomics) || {};
    const cb = (cfg && cfg.crewBench) || {};
    const exps = (cfg && Array.isArray(cfg.experiments)) ? cfg.experiments : [];
    const verifiedEvents = ((cfg && Array.isArray(cfg.events)) ? cfg.events : []).filter(
      (e) => e.verified && e.piiScrubbed
    ).length;
    const winners = exps.filter((e) => e.status === 'winner').map((e) => `${e.id}(+${e.liftPct}%)`);
    const waiting = exps
      .filter((e) => e.status === 'underpowered' || e.status === 'running')
      .map((e) => `${e.id}(${Math.min(e.controlN, e.treatmentN)}/${e.requiredPerArm})`);
    const failed = [];
    for (const e of exps) {
      if (e.status === 'srm_failed' || e.srmPassed === false) failed.push(`${e.id}:SRM_FAIL(p=${e.srmPValue})`);
    }
    if (cfg && (ue.marginPositive === false || Number(ue.grossMarginPct || 0) < Number(cfg.marginFloorPct ?? 70))) {
      failed.push(`margin=${ue.grossMarginPct ?? 0}%<${cfg.marginFloorPct ?? 70}%`);
    }
    if (cb.gateStatus === 'FAIL') failed.push('crew-bench=FAIL');
    if (Number(ue.reviewLoopRoundsMax || 0) > 3) failed.push(`INV-LLM-07:maxRounds=${ue.reviewLoopRoundsMax}>3`);
    const gate = failed.length > 0 ? 'PUSHBACK' : waiting.length > 0 ? 'INSUFFICIENT_POWER' : 'PASS';
    const doneItems = [];
    if (verifiedEvents > 0) doneItems.push(`${verifiedEvents} verified PII-clean events`);
    if (winners.length > 0) doneItems.push(`powered winners: ${winners.join(', ')}`);
    const periodRaw = cmd.action === 'brief'
      ? String(cmd.value || 'daily').trim()
      : String(cmd.value || '').replace(/^brief\s*/i, '').trim() || 'daily';
    const brief = formatMorningBrief({
      period: periodRaw || 'daily',
      gate,
      done: doneItems,
      waitingOnYou: waiting,
      failed,
      unitEconomics: ue,
      crewBench: cb,
      marginFloorPct: (cfg && cfg.marginFloorPct) ?? 70.0,
      metricVerified: (cfg && cfg.northStarMetric) || '4-Part Morning Metric Brief verified.',
      vanityOrMarginLeakCut:
        (cfg && Array.isArray(cfg.vanityMetricsCut) && cfg.vanityMetricsCut[0]) ||
        'Delta-only brief — zero vanity totals emitted.',
      proof: '.measureup.json deterministic check',
    });
    return `MEASUREUP 4-Part Morning Metric Brief:\n${brief}\n\n${formatLedgerContext(cwd, env, digestOpts)}`;
  }

  if (cmd.action === 'report') {
    const cfg = readLedger(cwd, env);
    const ue = (cfg && cfg.unitEconomics) || {};
    const dc = (cfg && Array.isArray(cfg.domainCraftCompression) && cfg.domainCraftCompression[0]) || null;
    const gate = ue.marginPositive === false && cfg ? 'PUSHBACK' : 'PASS';
    const envelope = formatMetricEnvelope({
      id: cmd.value || 'MU-01',
      gate,
      marginPct: ue.grossMarginPct ?? 0,
      vvPerDollar: ue.vvPerDollar ?? 0,
      compressionPct: dc ? dc.compressionPct : 'n/a',
    });
    return `MEASUREUP Canonical Wire Report:\n${envelope}\n\n${formatLedgerContext(cwd, env, digestOpts)}`;
  }

  if (cmd.action === 'crew') {
    const crewSummary =
      formatCrewContext(cwd) ||
      'No sibling 13-Persona Crew stores or .rainmaker-inbox.jsonl records found in this workspace yet.';
    return `MEASUREUP (Delta Dana / Delta Dave) 13-Persona Crew Status:\n${crewSummary}\n\n${formatLedgerContext(cwd, env, digestOpts)}`;
  }

  if (cmd.action === 'share') {
    if (!cmd.value) {
      const cfg = readLedger(cwd, env);
      const shared = !cfg || cfg.shared !== false;
      return `MEASUREUP sharing is currently ${shared ? 'ON (stored in .measureup.json for git commit)' : 'OFF (stored locally in ~/.config/measureup/projects/ and excluded via .git/info/exclude)'}. Toggle with /measureup share on|off. Confirm in one short line.`;
    }
    const shared = cmd.value === 'on';
    writeLedger(cwd, { shared }, env);
    return shared
      ? `MEASUREUP sharing enabled: sanitized analytics ledger written to .measureup.json (ready to commit to git). Confirm in one short line.\n\n${formatLedgerContext(cwd, env, digestOpts)}`
      : 'MEASUREUP sharing disabled: .measureup.json moved to local storage (~/.config/measureup/projects/) and added to .git/info/exclude. Confirm in one short line.';
  }

  return '';
}


function _buildActivationFullContext(input, env, ensembleInfo, level) {
  try {
    const ss = require('./session-start');
    if (typeof ss.buildFullContext === 'function') {
      const out = ss.buildFullContext(input, env, ensembleInfo, level);
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
    if (typeof ss.buildSessionStartContext === 'function') {
      const out = ss.buildSessionStartContext(input, { ...(env || process.env), MEASUREUP_LEVEL: level });
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
    if (typeof ss.buildSessionContext === 'function') {
      const out = ss.buildSessionContext(input, { ...(env || process.env), MEASUREUP_LEVEL: level });
      if (out) return typeof out === 'string' ? out : (typeof out.text === 'string' ? out.text : '');
    }
  } catch { /* fallback to rules */ }
  try {
    const base =
      typeof formatEnsembleRules === 'function'
        ? formatEnsembleRules(rules(level), ensembleInfo)
        : rules(level);
    const cwd = (input && input.cwd) || process.cwd();
    const toolingLine = formatToolingDirective(resolveToolingState(cwd, env || process.env));
    return toolingLine ? `${base}\n\n${toolingLine}` : base;
  } catch {
    return '';
  }
}

function _handleActivatedPrompt(input, env = process.env) {
  const safeInput = input && typeof input === 'object' ? input : {};
  const safeEnv = env || process.env;
  const promptText = String(safeInput.prompt || '');
  const sessionId = safeInput.session_id || safeInput.sessionId || '';
  const cwd = safeInput.cwd || process.cwd();
  const sDir = typeof stateDir === 'function' ? stateDir(safeEnv) : null;
  const ensembleInfo = detectCrewEnsemble('measureup', cwd, safeEnv);
  const isLeader = Boolean(ensembleInfo.isEnsembleLeader || !ensembleInfo.installedPeers || ensembleInfo.installedPeers.length <= 1);
  const defLvl = (typeof defaultLevel === 'function' && defaultLevel(safeEnv) !== 'off') ? defaultLevel(safeEnv) : 'full';

  // 1. Global /crew on | /crew off | /crew status toggle
  const crewCmd = _act.parseCrewCommand(promptText);
  if (crewCmd) {
    if (crewCmd.crewAction === 'on') {
      _act.writeCrewSessionState(sessionId, { enabled: true, level: crewCmd.level || defLvl }, safeEnv);
      _act.writePersonaSessionState('measureup', sessionId, { enabled: null, oneShot: false, oneShotLevel: null }, safeEnv, sDir);
      _act.clearHydrated('measureup', sessionId, sDir);
      return isLeader ? _act.formatCrewRosterBanner(ensembleInfo, crewCmd.level || defLvl) : '';
    }
    if (crewCmd.crewAction === 'off') {
      _act.writeCrewSessionState(sessionId, { enabled: false }, safeEnv);
      _act.writePersonaSessionState('measureup', sessionId, { enabled: false, level: 'off', oneShot: false }, safeEnv, sDir);
      _act.clearHydrated('measureup', sessionId, sDir);
      return isLeader
        ? 'CREW MODE OFF for this session. All personas returned to standby (use /<persona> <prompt> for one-shot tasks, /<persona> on to enable one persona, or /crew on to re-enable Crew). Confirm in one short line.'
        : '';
    }
    if (crewCmd.crewAction === 'status') {
      return isLeader ? _act.formatCrewStatusBanner(ensembleInfo, sessionId, safeEnv) : '';
    }
  }

  const cmd = parseCommand(promptText);
  const actBefore = _act.resolveActivation('measureup', sessionId, safeEnv, {
    personaStateDir: sDir,
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });

  // 2. Ordinary prompt (no /<persona> command)
  if (!cmd) {
    if (_act.isPersonaBranchSlash('measureup', ["delta","dana","dave"], promptText)) {
      _act.writePersonaSessionState('measureup', sessionId, { oneShot: true, oneShotLevel: actBefore.active ? actBefore.level : defLvl }, safeEnv, sDir);
      return '';
    }
    _act.clearPersonaOneShot('measureup', sessionId, safeEnv, sDir);
    const act = _act.resolveActivation('measureup', sessionId, safeEnv, {
      personaStateDir: sDir,
      defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
    });
    if (!act.active) return '';
    if ((act.mode === 'crew' || act.mode === 'persona') && !_act.isHydrated('measureup', sessionId, sDir) && _act.matchesPersonaRelevance('measureup', promptText)) {
      _act.markHydrated('measureup', sessionId, sDir);
      return _buildActivationFullContext(safeInput, safeEnv, ensembleInfo, act.level);
    }
    return '';
  }

  // 3. One-shot ("onesie-twosie") task invocation: /<id> <prompt>
  if (typeof cmd === 'object' && cmd.action === 'oneshot') {
    const oneLevel = cmd.level || (actBefore.active ? actBefore.level : defLvl);
    _act.writePersonaSessionState('measureup', sessionId, { oneShot: true, oneShotLevel: oneLevel }, safeEnv, sDir);
    const fullCtx = _buildActivationFullContext(safeInput, safeEnv, ensembleInfo, oneLevel);
    return _act.formatOneShotHeader('MeasureUp', 'measureup', oneLevel) + (fullCtx ? '\n\n' + fullCtx : '');
  }

  // 4. Status query: /<id> status
  if (typeof cmd === 'object' && cmd.action === 'status') {
    return _act.formatPersonaStatusLine('MeasureUp', 'measureup', actBefore);
  }

  // 5. Known subcommands (map, load, memory, triage, verify, persona, share, etc.)
  if (typeof cmd === 'object' && cmd.action) {
    return null; // delegate to native main() subcommand handler
  }

  // 6. Explicit enable / disable / level switch
  if (cmd === 'off') {
    _act.writePersonaSessionState('measureup', sessionId, { enabled: false, level: 'off', oneShot: false }, safeEnv, sDir);
    _act.clearHydrated('measureup', sessionId, sDir);
    try { writeLevel(sessionId, 'off', safeEnv); } catch { /* best-effort */ }
    return 'MEASUREUP MODE OFF for this session (returned to standby). Confirm in one short line.';
  }
  if (cmd === 'on' || cmd === 'lite' || cmd === 'full' || cmd === 'paranoid') {
    const curLvl = actBefore.active ? actBefore.level : defLvl;
    const next = cmd === 'on' ? curLvl : cmd;
    _act.writePersonaSessionState('measureup', sessionId, { enabled: true, level: next, oneShot: false }, safeEnv, sDir);
    _act.markHydrated('measureup', sessionId, sDir);
    try { writeLevel(sessionId, next, safeEnv); } catch { /* best-effort */ }
    return null; // delegate to native main() to emit persona-flavored level confirmation + rules
  }

  return null;
}

async function main() {
  const input = await readInput();
  const _activatedOut = _handleActivatedPrompt(input, process.env);
  if (_activatedOut !== null) {
    if (_activatedOut) emitContext('UserPromptSubmit', _activatedOut);
    return;
  }
  const cmd = parseCommand(input.prompt);
  if (!cmd) return;

  const id = input.session_id;
  const cwd = input.cwd || process.cwd();
  const current = readLevel(id);
  const cfg = readLedger(cwd);
  const persona = (cfg && cfg.persona) || readPersona(id);

  if (typeof cmd === 'object' && cmd.action) {
    if (cmd.action === 'persona' && cmd.value) {
      try {
        writePersona(id, cmd.value);
      } catch {
        // Best-effort session persona sync
      }
    }
    emitContext('UserPromptSubmit', handleSubcommand(cmd, cwd, process.env));
    return;
  }

  if (cmd === 'unknown') {
    emitContext(
      'UserPromptSubmit',
      `MEASUREUP: unknown command or level. Use lite, full, paranoid, ultra, off, persona dana|dave, northstar <text>, margin-floor <pct>, track, experiment, economics, compression, bench, brief, report, crew, share on|off, or memory inspect|pin|edit|forget|reset. Level stays ${current}.`
    );
    return;
  }

  const next = cmd === 'on' ? (current === 'off' ? 'full' : current) : cmd;
  writeLevel(id, next);
  if (next === 'off') {
    emitContext('UserPromptSubmit', 'MEASUREUP MODE OFF for this session. Confirm in one short line.');
    return;
  }
  const ensembleInfo = detectCrewEnsemble('measureup', cwd, process.env);
  const toolingLine = formatToolingDirective(resolveToolingState(cwd, process.env));
  const rulesText = formatEnsembleRules(rules(next, persona), ensembleInfo);
  emitContext(
    'UserPromptSubmit',
    `MEASUREUP level is now ${next}. Confirm in one short line.\n\n${rulesText}${toolingLine ? `\n\n${toolingLine}` : ''}`
  );
}

module.exports = { parseCommand, handleSubcommand };

if (require.main === module) {
  main().finally(() => setTimeout(() => process.exit(0), 0));
}
