// MeasureUp (Delta Dana / Delta Dave) native extension for Pi and Oh My Pi (omp).
// Renders live TUI status strip, registers /measureup, /delta, and /measureup-{track,experiment,economics,report,memory}
// commands (including unified $CREW_CONFIG_DIR Memory Inspector inspect|pin|edit|forget|reset),
// and injects active rules + compact .measureup.json & $CREW_CONFIG_DIR memory digests on before_agent_start.

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  LEVELS,
  DEFAULT_LEVEL,
  normalizeLevel,
  normalizePersona,
  personaLabel,
  defaultLevel,
  defaultPersona,
  readGuardStats,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
} = require('../hooks/lib.js');
const {
  readLedger,
  writeLedger,
  readCrewPeerStores,
  formatLedgerContext,
} = require('../hooks/ledger.js');
const { parseCommand, handleSubcommand } = require('../hooks/prompt.js');
const {
  selectMemoriesForTurn,
  DEFAULT_INJECTION_TOKEN_BUDGET,
} = require('../hooks/memory.js');

export function parseMeasureupCommand(rawInput, currentLevel = DEFAULT_LEVEL) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed) {
    return currentLevel && currentLevel !== 'off'
      ? { type: 'status' }
      : { type: 'set-level', level: DEFAULT_LEVEL };
  }
  const parts = trimmed.split(/\s+/);
  const verb = parts[0].toLowerCase();

  if (verb === 'status') return { type: 'status' };
  if (verb === 'memory') {
    const parsed = parseCommand(`/measureup-memory ${trimmed.slice(6).trim()}`.trim());
    return { type: 'subcommand', cmd: parsed };
  }
  if (verb === 'persona') {
    const p = normalizePersona(parts[1]);
    return p ? { type: 'persona', value: p } : { type: 'invalid' };
  }
  const directPersona = normalizePersona(verb);
  if (directPersona && parts.length === 1) {
    return { type: 'persona', value: directPersona };
  }
  if (verb === 'share') {
    const toggle = (parts[1] || '').toLowerCase();
    return toggle === 'on' || toggle === 'off'
      ? { type: 'share', value: toggle }
      : { type: 'invalid' };
  }

  const normalized = normalizeLevel(verb);
  if (normalized && parts.length === 1) {
    return { type: 'set-level', level: normalized };
  }

  const parsed = parseCommand(`/measureup ${trimmed}`);
  if (parsed && typeof parsed === 'object' && parsed.action) {
    return { type: 'subcommand', cmd: parsed };
  }
  return { type: 'invalid' };
}

export default function registerMeasureupPi(host) {
  let activeLevel = defaultLevel();
  let agentBusy = false;

  function renderStatusStrip(ctx) {
    const ui = ctx?.ui;
    if (!ui?.setStatus) return;
    if (activeLevel === 'off') {
      ui.setStatus('measureup', undefined);
      return;
    }
    let paint = (_tone, text) => text;
    try {
      if (ui.theme && typeof ui.theme.fg === 'function') {
        paint = (t, s) => ui.theme.fg(t, s);
      }
    } catch {
      return;
    }
    const cwd = process.cwd();
    const cfg = readLedger(cwd);
    const persona = (cfg && cfg.persona) || defaultPersona();
    const { inboxPendingCount } = readCrewPeerStores(cwd);
    const guard = readGuardStats();
    const dot = agentBusy ? paint('accent', '●') : paint('dim', '○');
    const badge = `${dot} 📊 ${paint('muted', `measureup(${persona}):`)} ${paint('text', activeLevel.toUpperCase())}`;
    const details = [];
    if (cfg && cfg.northStarMetric) details.push(cfg.northStarMetric.slice(0, 24));
    if (cfg && Number.isFinite(Number(cfg.marginFloorPct))) {
      details.push(`floor ${cfg.marginFloorPct}%`);
    }
    if (inboxPendingCount > 0) details.push(`📥 ${inboxPendingCount} inbox`);
    if (guard && guard.total > 0) details.push(`🛡️ ${guard.total} blocked`);
    const suffix = details.length ? paint('muted', ` · ${details.join(' · ')}`) : '';
    ui.setStatus('measureup', badge + suffix);
  }

  const commandSpec = {
    description:
      'Configure MeasureUp level (lite|full|paranoid|off), Delta Dana/Dave persona, northstar, margin-floor, memory inspector, or git sharing',
    getArgumentCompletions: (prefix) => {
      const p = String(prefix || '').trimStart();
      return [
        ...LEVELS,
        'ultra',
        'off',
        'status',
        'persona dana',
        'persona dave',
        'northstar ',
        'margin-floor ',
        'track',
        'experiment',
        'economics',
        'compression',
        'bench',
        'brief',
        'report',
        'crew',
        'share on',
        'share off',
        'memory inspect',
        'memory pin ',
        'memory edit ',
        'memory forget ',
        'memory reset confirm',
      ]
        .filter((opt) => opt.startsWith(p))
        .map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const cwd = process.cwd();
      const cmd = parseMeasureupCommand(args, activeLevel);

      if (cmd.type === 'status') {
        const cfg = readLedger(cwd);
        const pName = personaLabel((cfg && cfg.persona) || defaultPersona());
        const margin = (cfg && cfg.unitEconomics && cfg.unitEconomics.grossMarginPct) ?? 0;
        const floor = (cfg && cfg.marginFloorPct) ?? 70;
        ctx?.ui?.notify?.(
          `MeasureUp [${activeLevel}] • ${pName} • margin: ${margin}% (floor ${floor}%) • northStar: ${(cfg && cfg.northStarMetric) || 'unset'}`,
          'info'
        );
        return;
      }
      if (cmd.type === 'set-level') {
        activeLevel = cmd.level;
        host.appendEntry?.('measureup-level', { level: activeLevel });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`MeasureUp level switched to ${activeLevel}.`, 'info');
        return;
      }
      if (cmd.type === 'persona') {
        const saved = writeLedger(cwd, { persona: cmd.value });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(`MeasureUp persona switched to ${personaLabel(saved.persona)}.`, 'info');
        return;
      }
      if (cmd.type === 'share') {
        const shared = cmd.value === 'on';
        writeLedger(cwd, { shared });
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(
          `Git sharing of .measureup.json ${shared ? 'enabled' : 'disabled (moved local)'}.`,
          'info'
        );
        return;
      }
      if (cmd.type === 'subcommand' && cmd.cmd) {
        const out = handleSubcommand(cmd.cmd, cwd, process.env);
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(out || 'MeasureUp command completed.', 'info');
        return;
      }
      ctx?.ui?.notify?.(
        'Usage: /measureup [lite|full|paranoid|off|persona dana|dave|northstar <text>|margin-floor <pct>|track|experiment|economics|compression|bench|brief|report|crew|share on|off|memory inspect|pin|edit|forget|reset]',
        'warning'
      );
    },
  };

  host.registerCommand('measureup', commandSpec);
  host.registerCommand('delta', commandSpec);

  for (const skillCmd of [
    'measureup-track',
    'measureup-experiment',
    'measureup-economics',
    'measureup-report',
  ]) {
    host.registerCommand(skillCmd, {
      description: `Run /skill:${skillCmd}`,
      handler: (args, ctx) => {
        const trimmed = String(args || '').trim();
        const prompt = trimmed ? `/skill:${skillCmd} ${trimmed}` : `/skill:${skillCmd}`;
        if (ctx?.isIdle?.() === false) {
          host.sendUserMessage?.(prompt, { expandPromptTemplates: true, deliverAs: 'followUp' });
        } else {
          host.sendUserMessage?.(prompt, { expandPromptTemplates: true });
        }
      },
    });
  }

  host.registerCommand('measureup-memory', {
    description:
      'Unified $CREW_CONFIG_DIR 3-Tier Memory Inspector: inspect | pin <bucket> <id> [on|off] | edit <bucket> <id> <text> | forget <bucket> <id> | reset confirm [bucket]',
    getArgumentCompletions: (prefix) => {
      const p = String(prefix || '').trimStart();
      return ['inspect', 'pin ', 'edit ', 'forget ', 'reset confirm']
        .filter((opt) => opt.startsWith(p))
        .map((value) => ({ value, label: value }));
    },
    handler: async (args, ctx) => {
      const trimmed = String(args || '').trim();
      const parsed = parseCommand(`/measureup-memory ${trimmed}`.trim());
      if (parsed && typeof parsed === 'object' && parsed.action === 'memory' && parsed.op !== 'unknown') {
        const out = handleSubcommand(parsed, process.cwd(), process.env);
        renderStatusStrip(ctx);
        ctx?.ui?.notify?.(out, 'info');
        return;
      }
      const prompt = trimmed ? `/skill:measureup-memory ${trimmed}` : '/skill:measureup-memory';
      if (ctx?.isIdle?.() === false) {
        host.sendUserMessage?.(prompt, { expandPromptTemplates: true, deliverAs: 'followUp' });
      } else {
        host.sendUserMessage?.(prompt, { expandPromptTemplates: true });
      }
    },
  });

  host.on('session_start', async (_evt, ctx) => {
    activeLevel = defaultLevel();
    renderStatusStrip(ctx);
  });

  host.on('agent_start', async (_evt, ctx) => {
    agentBusy = true;
    renderStatusStrip(ctx);
  });

  host.on('agent_end', async (_evt, ctx) => {
    agentBusy = false;
    renderStatusStrip(ctx);
  });

  host.on('before_agent_start', async (evt) => {
    if (!activeLevel || activeLevel === 'off') {
      if (evt?.systemPromptOptions?.sections) {
        delete evt.systemPromptOptions.sections.measureup;
      }
      return;
    }

    const cwd = process.cwd();
    const cfg = readLedger(cwd);
    const persona = (cfg && cfg.persona) || defaultPersona();
    const enclave = (cfg && cfg.enclavePosture) || 'commercial';
    const ensembleInfo = detectCrewEnsemble('measureup', cwd, process.env);

    const parts = [formatEnsembleRules(rules(activeLevel, persona), ensembleInfo)];

    try {
      const ledgerCtx = formatLedgerContext(cwd, process.env, {
        isEnsembleLeader: ensembleInfo.isEnsembleLeader,
      });
      if (ledgerCtx) parts.push(ledgerCtx);
    } catch {
      // Best-effort compact store digest
    }

    try {
      const mem = selectMemoriesForTurn(
        {
          domain: 'analytics',
          text: (cfg && cfg.northStarMetric) || '',
        },
        {
          env: process.env,
          enclave,
          maxTokens: DEFAULT_INJECTION_TOKEN_BUDGET,
        }
      );
      if (mem && mem.text) parts.push(mem.text);
    } catch {
      // Best-effort bounded $CREW_CONFIG_DIR memory digest
    }

    const bundle = parts.join('\n\n');
    if (evt?.systemPromptOptions?.sections && typeof evt.systemPromptOptions.sections === 'object') {
      evt.systemPromptOptions.sections.measureup = bundle;
      return;
    }
    if (Array.isArray(evt?.systemPrompt)) {
      return { systemPrompt: [...evt.systemPrompt, bundle] };
    }
    const prefix = evt?.systemPrompt ? `${evt.systemPrompt}\n\n` : '';
    return { systemPrompt: `${prefix}${bundle}` };
  });
}
