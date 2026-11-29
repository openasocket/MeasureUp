'use strict';
const _act = require('./activation');
// SubagentStart: forward the active MeasureUp (Delta Dana / Delta Dave) ruleset,
// compact .measureup.json store digest (<= 800 tokens), and deviation-driven top-K
// dead-ends & insights from $CREW_CONFIG_DIR (<= 1500 tokens) to spawned child subagents.
// MEASUREUP_SUBAGENTS=0 disables forwarding.

const {
  readInput,
  readLevel,
  readPersona,
  emitContext,
  rules,
  detectCrewEnsemble,
  formatEnsembleRules,
  resolveToolingState,
  formatToolingDirective,
  stateDir,
  defaultLevel,
} = require('./lib');
const { readLedger, formatLedgerContext } = require('./ledger');
const { selectMemoriesForTurn, MIN_INJECTION_TOKEN_BUDGET } = require('./memory');

(async () => {
  if (process.env.MEASUREUP_SUBAGENTS === '0') return;
  const input = await readInput();
  const _sid = input.session_id || input.sessionId || '';
  const _cwd0 = input.cwd || process.cwd();
  const _ens0 = detectCrewEnsemble('measureup', _cwd0, process.env);
  if (_act.isSubagentUtilityOrSibling('measureup', input, _ens0)) return;
  const _selfSub = _act.isSubagentTargetingSelf('measureup', input);
  const _sDir = typeof stateDir === 'function' ? stateDir(process.env) : null;
  const _actRes = _act.resolveActivation('measureup', _sid, process.env, {
    personaStateDir: _sDir,
    defaultLevelFn: typeof defaultLevel === 'function' ? defaultLevel : null,
  });
  if (!_selfSub && !_actRes.active) return;
  const level = _actRes.active ? _actRes.level : (typeof defaultLevel === 'function' && defaultLevel(process.env) !== 'off' ? defaultLevel(process.env) : 'full');
  if (!_selfSub && _actRes.mode === 'crew') {
    if (_ens0.isEnsembleLeader || (_ens0.installedPeers && _ens0.installedPeers.length <= 1)) {
      const roster = _act.formatCrewRosterBanner(_ens0, level);
      if (roster) emitContext('SubagentStart', roster);
    }
    return;
  }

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
      text: [input.prompt, input.agent_name, cfg && cfg.northStarMetric].filter(Boolean).join(' '),
    };
    const mem = selectMemoriesForTurn(query, {
      env: process.env,
      enclave,
      maxTokens: MIN_INJECTION_TOKEN_BUDGET,
    });
    if (mem && mem.text) blocks.push(mem.text);
  } catch {
    // Best-effort bounded subagent memory forwarding
  }

  emitContext('SubagentStart', blocks.join('\n\n'));
})().finally(() => setTimeout(() => process.exit(0), 0));
