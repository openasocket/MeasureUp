'use strict';
const _act = require('./activation');
// SessionStart: load MeasureUp (Delta Dana / Delta Dave) ruleset for the session's active level and persona,
// adapt for Singleton vs. 13-Persona Crew Ensemble mode, append compact .measureup.json store digest
// (<= 800 tokens — NEVER raw .json dumps, emitting Crew Peers only when Ensemble Leader),
// and append deviation-driven Tier 1/2 memory digest from $CREW_CONFIG_DIR (<= 2000 tokens, ceiling <= 2500).

const {
  readInput,
  readLevel,
  writeLevel,
  readPersona,
  emitContext,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
  resolveToolingState,
  formatToolingDirective,
  defaultLevel,
  stateDir,
} = require('./lib');
const { readLedger, formatLedgerContext } = require('./ledger');
const { selectMemoriesForTurn, DEFAULT_INJECTION_TOKEN_BUDGET } = require('./memory');
const { maybeSpawnBackgroundUpdateCheck } = require('../lib/auto-update');

(async () => {
  const input = await readInput();
  try {
    maybeSpawnBackgroundUpdateCheck({
      env: process.env,
      harness: input.harness || null,
    });
  } catch {
    // Best-effort zero-stdout <1 ms daily solo auto-update trigger
  }
  const _sid = input.session_id || input.sessionId || '';
  const _cwd0 = input.cwd || process.cwd();
  const _sDir = typeof stateDir === 'function' ? stateDir(process.env) : null;
  const _actRes = _act.resolveActivation('measureup', _sid, process.env, {
    personaStateDir: _sDir,
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });
  if (!_actRes.active) return;
  const level = _actRes.level;
  try { writeLevel(_sid, level); } catch { /* best-effort */ }
  const _ensCheck = detectCrewEnsemble('measureup', _cwd0, process.env);
  if (_actRes.mode === 'crew') {
    if (_ensCheck.isEnsembleLeader || (_ensCheck.installedPeers && _ensCheck.installedPeers.length <= 1)) {
      const roster = _act.formatCrewRosterBanner(_ensCheck, level);
      if (roster) emitContext('SessionStart', roster);
    }
    return;
  }
  _act.markHydrated('measureup', _sid, _sDir);

  const cwd = input.cwd || process.cwd();
  const cfg = readLedger(cwd);
  const persona = (cfg && cfg.persona) || readPersona(input.session_id);
  const enclave = (cfg && cfg.enclavePosture) || 'commercial';
  const ensembleInfo = detectCrewEnsemble('measureup', cwd, process.env);

  const blocks = [formatEnsembleRules(rules(level, persona), ensembleInfo)];

  try {
    const toolingLine = formatToolingDirective(resolveToolingState(cwd, process.env));
    if (toolingLine) blocks.push(toolingLine);
  } catch {
    // Best-effort tooling status line
  }

  try {
    const ledgerDigest = formatLedgerContext(cwd, process.env, {
      isEnsembleLeader: ensembleInfo.isEnsembleLeader,
    });
    if (ledgerDigest) blocks.push(ledgerDigest);
  } catch {
    // Best-effort compact store digest
  }

  try {
    const query = {
      domain: input.domain || 'analytics',
      boundary: input.boundary || '',
      failureSignature: input.failureSignature || '',
      text: [input.prompt, cfg && cfg.northStarMetric].filter(Boolean).join(' '),
    };
    const mem = selectMemoriesForTurn(query, {
      env: process.env,
      enclave,
      maxTokens: DEFAULT_INJECTION_TOKEN_BUDGET,
    });
    if (mem && mem.text) blocks.push(mem.text);
  } catch {
    // Best-effort bounded memory injection
  }

  emitContext('SessionStart', blocks.join('\n\n'));
})().finally(() => setTimeout(() => process.exit(0), 0));
