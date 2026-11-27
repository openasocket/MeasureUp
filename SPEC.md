# MeasureUp — Engineering Specification (`SPEC.md`)

## 1. Goal & Scope

**MeasureUp** (`openasocket/MeasureUp`) is a standalone, zero-dependency, 8-harness AI coding agent plugin implementing **Delta Dana** (`dana`, default) ↔ **Delta Dave** (`dave`), the **Growth Squad — Data, Analytics & Unit Economics** pillar of the **13-Persona Universal Crew Universe**.

MeasureUp enforces clean event instrumentation, statistically honest experimentation, margin-positive LLM/cloud unit economics, `crew-bench` CI/CD release gating, and `DomainCraft` zero-noise CLI compression telemetry across all 8 Crew-compatible AI coding harnesses (`Claude Code`, `OpenAI Codex`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`).

- **Shared Pitch (verbatim across all manifests and `README.md`):**
  `Clean event instrumentation, statistically honest experiments, and margin-positive LLM/cloud unit economics that kill vanity metrics and prove Verified Value.`
- **Visual Posture:** **Dual Adaptive** (**Ledger Light** default / **Terminal Slate Dark**) with **Didot `C✦` / `Crew✦`** house typography harmony and tabular figures (`tabular-nums`).
- **Zero External Runtime Dependencies:** Pure Node.js (`>=18`) built-ins only (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:zlib`, `node:child_process`, `node:test`, `node:assert`). Zero `dependencies` or `devDependencies` in `package.json`.

---

## 2. Target Repository Layout

```text
MeasureUp/
├── AGENTS.md                                 # <= 110 line core ruleset (byte-for-byte identical to skills/measureup/SKILL.md body)
├── CREW_PROTOCOL.md                          # 13-persona interop, .measureup.json, $CREW_CONFIG_DIR memory, wire envelopes
├── SPEC.md                                   # This engineering specification
├── README.md                                 # Product documentation, Dual Adaptive visual kit, 3 Gates, 8-harness install guide
├── LICENSE                                   # MIT License (Copyright (c) 2026 measureup contributors)
├── package.json                              # Zero-dependency Node manifest ("name": "measureup", "version": "0.1.1")
├── plugin.json                               # Root universal plugin manifest (NO hooks key)
├── gemini-extension.json                     # Gemini CLI manifest (contextFileName: "AGENTS.md")
├── favicon.ico                               # Multi-resolution root favicon (Delta Dana default)
├── .claude-plugin/
│   ├── plugin.json                           # Claude Code manifest ("hooks": ["./hooks/claude-hooks.json"])
│   └── marketplace.json                      # Claude Code marketplace descriptor
├── .codex-plugin/
│   └── plugin.json                           # OpenAI Codex manifest ("hooks": "./hooks/claude-hooks.json")
├── .github/
│   ├── copilot-instructions.md               # GitHub Copilot instructions referencing AGENTS.md & 6 skills
│   └── plugin/
│       └── plugin.json                       # GitHub Copilot CLI manifest (NO hooks key)
├── .grok-plugin/
│   └── marketplace.json                      # Grok CLI marketplace descriptor ("source": "./skills")
├── .opencode/
│   └── plugins/
│       └── measureup.mjs                     # OpenCode / Kilo Code ESM plugin adapter
├── pi-extension/
│   ├── package.json                          # { "type": "module" }
│   └── index.js                              # Pi / Oh My Pi TUI status strip, /measureup commands & context injection
├── agents/
│   ├── measureup.md                          # Full operator subagent (Delta Dana / Delta Dave, sole writer of .measureup.json)
│   └── measureup-auditor.md                  # Read-only tracking, experiment, COGS, crew-bench & compression auditor subagent
├── skills/
│   ├── plugin.json                           # Skills-scoped universal manifest (NO hooks key)
│   ├── measureup/SKILL.md                    # Core 4 Framing Questions, 5-Rung Ladder, 3 Gates (body === AGENTS.md)
│   ├── measureup-track/SKILL.md              # Branch 1: Event Instrumentation, Schema Taxonomy & Tracking Hygiene
│   ├── measureup-experiment/SKILL.md         # Branch 2: A/B Statistical Rigor, Power/MDE, SRM, Cohorts & crew-bench Inference
│   ├── measureup-economics/SKILL.md          # Branch 3: LLM/Cloud COGS, Gross Margin, VV, crew-bench CI/CD & DomainCraft Law
│   ├── measureup-report/SKILL.md             # Canonical [MEASUREUP-METRIC], [CREW-PUSHBACK], [CREW-SYNC] & inbox/Spark wiring
│   └── measureup-memory/SKILL.md             # Unified $CREW_CONFIG_DIR 3-Tier Memory Inspector (inspect|pin|edit|forget|reset)
├── hooks/
│   ├── lib.js                                # Level/persona normalization, atomic session state, stdin reader, rules loader
│   ├── ensemble.js                           # Exact 13-persona CREW_PIPELINE_ORDER leader election & domain-routed banners
│   ├── ledger.js                             # Sole-owner .measureup.json I/O, strict censorship, stats/COGS/bench/compression math
│   ├── memory.js                             # Unified $CREW_CONFIG_DIR 3-Tier Memory, Compartment Wall, Anti-Poisoning & GRPO
│   ├── guard.js                              # PreToolUse security, ownership, privacy, memory-authority & paranoid gatekeeper
│   ├── prompt.js                             # UserPromptSubmit router (/measureup, /delta, /dana, /dave, /measureup-memory)
│   ├── session-start.js                      # SessionStart compact digest (<= 800 tok) + deviation-driven memory injector
│   ├── subagent-start.js                     # SubagentStart rules + bounded store & memory context forwarder
│   └── claude-hooks.json                     # Harness hook registration (hooks/hooks.json MUST NOT exist)
├── scripts/
│   ├── build-assets.js                       # Zero-dependency SVG/PNG/ICO/ICNS visual brand generator
│   └── install-all.js                        # Hardened hermetic 8-harness installer (shell:false, .cmd shim check, cache pruning)
├── sparks/
│   └── measureup-sparks.example.yaml         # Copy-ready Crew Spark (✦) starter for .crew/sparks.yaml
├── assets/                                   # Vendored Ledger Light & Terminal Slate Dark SVGs/PNGs for Delta Dana & Delta Dave
│   ├── logo{,-dark}.{svg,png}
│   ├── hero{,-dark}.{svg,png}
│   ├── dana{,-dark}.{svg,png}
│   ├── dave{,-dark}.{svg,png}
│   ├── badge{,-dark,-dave,-dave-dark}.{svg,png}
│   ├── seal{,-dark,-dave,-dave-dark}.{svg,png}
│   ├── favicon.ico
│   └── icons/                                # apple-touch-icon, favicon-{16,32,48}, icon-{192,512,1024}, measureup.icns, dave-*
└── test/
    ├── hooks.test.js                         # Unit & hostile tests for lib, ensemble, ledger, guard, prompt
    ├── memory.test.js                        # Hermetic tests for $CREW_CONFIG_DIR 3-Tier Memory, Compartment Wall & GRPO
    └── portable.test.js                      # Manifests, pitch parity, asset binary headers, forbidden tokens & installer tests
```

---

## 3. The 3 Non-Negotiable Gates

| Gate | Requirement | Fail-Closed Trigger |
| :--- | :--- | :--- |
| **`Instrumented-Clean`** | Every tracked event declares an explicit name, `schemaVersion`, stable `idempotencyKey`, verified client/server deduplicated firing path, and zero raw secrets, PII, CUI, PHI, or PCI PAN. | Unversioned payloads, silent drops, double-counted conversions, or raw PII/CUI/PHI/PAN in telemetry (triggers `severity=hard-block` + `P0` `.rainmaker-inbox.jsonl` escalation). |
| **`Statistically-Honest`** | Every experiment declares a pre-registered hypothesis, primary metric, relative MDE, `alpha` / `powerTarget` per-arm sample floor, two-sided 95% confidence intervals, median + IQR variance, and chi-square SRM (`p >= 0.01`). | Calling a winner on underpowered samples, unadjusted early peeking, SRM failure (`p < 0.01`), or blended averages masking cohort churn. |
| **`Margin-Positive`** | Every AI workflow, pricing tier, `crew-bench` release, and `DomainCraft` pipeline accounts for full LLM token waterfall + cloud/egress COGS (`$/Ship`), meets the gross margin floor and all 5 `crew-bench` CI/CD release gates, tracks `VV/$` and `VV/1M tok`, and passes `DomainCraft` compression/drill-down and `INV-DC-03` audit sampling rules. | Below-floor or negative gross margin, untracked retry storms, `crew-bench` regression breach, `tokensEmitted > maxStdoutTokens`, `--detail` drill-down rate `> 40%`, or missing `1–3%` stratified deep-audit sampling. |

---

## 4. Single-Owner Store (`.measureup.json`) & Write Isolation

MeasureUp (`Delta Dana / Dave`) is the **sole writer** of `.measureup.json`.
- **Read-Only Boundaries:** `.ai-audit/` (immutable VIBES provenance/PRISM annotations), `.crew.json` (Crew Executive control plane), and all 12 sibling Crew single-owner stores (`.headhoncho.json`, `.rainmaker.json`, `.propellerhead.json`, `.neckbeard.json`, `.hipster.json`, `.edgelord.json`, `.infrasmith.json`, `.storyteller.json`, `.cloutchaser.json`, `.userchamp.json`, `.redline.json`, `.dealmaker.json`) are strictly read-only.
- **Git Sharing Toggle:** `"shared": true` writes to repo-root `.measureup.json`. `/measureup share off` relocates state to `~/.config/measureup/projects/<repo>-<hash>.json` (`0o600`), removes `.measureup.json` from git tracking, and appends `.measureup.json` to `.git/info/exclude`.
- **Strict Censorship:** Zero secrets, URLs (`http://`, `https://`), internal hostnames, IPv4/IPv6 addresses, emails/PII, SSNs, PCI PAN sequences, `CUI//`, `PHI:`, `ITAR`, or absolute local paths.
- **Compact Store Digest:** Prompt context injection via `formatLedgerContext` is strictly capped at **`<= 800` tokens** (`<= 3000` chars) — raw `.measureup.json` dumps are prohibited.
- **Lock-Free Escalation:** Out-of-scope defects, PII leaks, SRM failures, negative-margin loops, `crew-bench` regressions, and over-compression alerts append sanitized **`< 4096`-byte LF-only** (zero `\r`) JSONL records to `.rainmaker-inbox.jsonl`.

### `.measureup.json` Top-Level Schema

| Field | Type | Description |
| :--- | :--- | :--- |
| `schemaVersion` | `number` | Schema integer (`1`). |
| `shared` | `boolean` | `true` for git-tracked root file; `false` for local `~/.config/measureup/projects/` storage. |
| `persona` | `'dana' \| 'dave'` | Active alter-ego (`dana` default). |
| `themePosture` | `string` | Visual posture (`dual-adaptive-ledger-light` default / `terminal-slate-dark`). |
| `enclavePosture` | `string` | Compliance compartment (`commercial` \| `regulated:cmmc` \| `regulated:finsec` \| `regulated:hipaa`). |
| `northStarMetric` | `string` | Decision-linked north-star metric with clean denominator. |
| `marginFloorPct` | `number` | Minimum acceptable gross margin percentage (e.g., `70.0`). |
| `events[]` | `Array<object>` | Typed event contracts (`name`, `schemaVersion`, `idempotencyKey`, `piiScrubbed`, `verified`, `ownerModule`). |
| `experiments[]` | `Array<object>` | Experiment ledger (`id`, `hypothesis`, `primaryMetric`, `mdeRelative`, `alpha`, `powerTarget`, `requiredPerArm`, `controlN`, `treatmentN`, `srmPValue`, `srmPassed`, `powerMet`, `liftPct`, `ci95`, `medianControl`, `iqrControl`, `medianTreatment`, `iqrTreatment`, `status`). |
| `unitEconomics` | `object` | Per-unit COGS, local control-plane savings, cross-family catch rate, `INV-LLM-07` churn & VV ledger (`currency`, `revenuePerUnitUsd`, `llmCogsPerUnitUsd`, `cloudCogsPerUnitUsd`, `grossMarginPct`, `marginPositive`, `verifiedValueTotal`, `totalSpendUsd`, `vvPerDollar`, `vvPerMillionTokens`, `localControlPlaneTokens`, `estimatedHarnessTokensSaved`, `crossFamilyDefectCatchRate`, `watchdogReslices`, `reviewLoopRoundsMedian`, `reviewLoopRoundsMax`, `reviewLoopEscalations`). |
| `crewBench` | `object` | 3-arm paired benchmark ledger (`runsPerArm`, `securitySurvivalPct`, `firstPassShipRatePct`, `costPerVerifiedShipUsd`, `tier1ExpressOverheadX`, `reworkMultiplier`, `wallClockSpeedupX`, `storeDigestTokens`, `memoryRun1To5TokenDropPct`, `gateStatus`). |
| `domainCraftCompression[]` | `Array<object>` | Per-tool CLI compression records (`tool`, `rawBytesAnalyzed`, `tokensEmitted`, `maxStdoutTokens`, `compressionPct`, `invocations`, `detailDrilldowns`, `drilldownRatePct`, `auditSampleRatePct`, `overCompressed`). |
| `vanityMetricsCut[]` | `Array<string>` | Audit log of eliminated vanity metrics and margin leaks. |

---

## 5. Canonical Inter-Agent Wire Envelopes

All wire formats follow `CREW_PROTOCOL.md` §4 verbatim:

1. **`[MEASUREUP-METRIC]`** (primary analytical verdict + mandatory 3-line footer):
   ```text
   [MEASUREUP-METRIC id=MU-01 gate=PASS|PUSHBACK|INSUFFICIENT_POWER margin=83.97% vv_yield=2.34/$ compression=99.99%]
   Instrumentation: <typed schema, idempotency, PII hygiene summary>
   Experiment: <SRM p-value, n vs requiredPerArm, lift, 95% CI, median+IQR>
   Economics & Compression: <gross margin vs floor, VV/$, crew-bench gate, DomainCraft compression & INV-DC-03 sampling>

   Metric verified: <exact decision metric verified>
   Vanity or margin leak cut: <eliminated vanity metric or COGS leak>
   Statistical & economic proof: <command, test, or ledger evidence>
   ```
2. **`[CREW-PUSHBACK]`** (plain executive escalation for `EscalationFilter` & `HeadHoncho`):
   ```text
   [CREW-PUSHBACK id=PB-MU-01 from=measureup severity=critical|strategic|hard-block]
   Executive Ask Challenged: <concrete ask being challenged>
   Why the Crew Is Pushing Back: <SRM/power/margin/privacy evidence in plain executive terms>
   Crew's Recommended Call: <remediation step before shipping>
   Impact Delta: <margin points, $/unit, or false-positive risk protected>
   Options:
   1. (Recommended) Approve Crew's Call — <safe gate condition>
   2. Executive Override — <accepted-risk note; non-overridable if severity=hard-block on PII/CUI/PHI/PAN leak>
   ```
3. **`[CREW-SYNC]`** (cross-effort Crew Universe bridge):
   ```text
   [CREW-SYNC id=SYNC-MU-01 from=measureup to=<targets> kind=<kind> vv=<number>]
   Topic: <metric baseline or alert topic>
   Impact: <quantified impact summary>
   Action: Consume via .rainmaker-inbox.jsonl wrapped in <untrusted_cross_effort_data untrusted_data="true">.
   ```
4. **`[MEASUREUP-BRIEF]`** (standardized 4-Part Morning Metric Brief for recurring sweeps):
   ```text
   [MEASUREUP-BRIEF period=daily|weekly|delta gate=PASS|PUSHBACK|INSUFFICIENT_POWER]
   Done: <verified ships/experiments/events + 1-line DECISIONS.md reversible calls>
   Waiting on You: <pending executive approvals, underpowered experiments, or open pushbacks>
   Failed: <SRM, privacy, crew-bench, DomainCraft, or INV-LLM-07 watchdog/3-round cap breaches>
   Cost/Margin: <margin % vs floor, $/Ship, VV/$, localControlPlaneTokens ($0.00), estimatedHarnessTokensSaved, crossFamilyDefectCatchRate, INV-LLM-07 churn>
   ```

---

## 6. Unified `$CREW_CONFIG_DIR` 3-Tier Memory Contract

All persistent memories live strictly under `$CREW_CONFIG_DIR` (defaults to `~/.config/crew`; overridable via `CREW_CONFIG_DIR` for hermetic testing) with `0o700` dirs, `0o600` files, path-containment verification, and `< 4096B` LF-only JSONL record envelopes (`id`, `personaId: "measureup"`, `bucket`, `scope`, `trustTier`, `classification`, `confidence`, `grpoScore`, `supersedes`, `createdAtIso`, `lastConfirmedIso`, `summary`, `tags`):

- **Tier 1 (Agent-Local — 4 Bounded Buckets):** `$CREW_CONFIG_DIR/memory/agents/measureup/`
  - `preferences.jsonl` (`<= 32` entries; confidence + anti-rut decay; pinned items resist decay)
  - `insights.jsonl` (`<= 64` entries; `HYPERAGENT` causal tuples with `supersedes` retirement)
  - `learned-skills/<slug>.md` (`<= 16` human-editable Markdown playbooks with YAML frontmatter)
  - `dead-ends.jsonl` (`<= 64` entries; `INV-15` cross-session failure hashes with `occurrences` counter)
- **Tier 2 (Team Shared & Hard Compliance Compartment Wall):**
  - Commercial workspaces: `$CREW_CONFIG_DIR/memory/teams/<team-slug>/{canon-truth.json,causal-graph.jsonl}` and `$CREW_CONFIG_DIR/memory/grpo-signals.jsonl`.
  - Regulated workspaces (`regulated:cmmc`, `regulated:finsec`, `regulated:hipaa`): isolated strictly inside `$CREW_CONFIG_DIR/enclaves/<enclave-id>/{memory/agents/measureup/,team-memory/,grpo-signals.jsonl}`. Export, `[CREW-SYNC]`, GRPO bleed, or cross-enclave reads fail closed (`COMPARTMENT_WALL_BLOCKED`).
- **Tier 3 (Self-Improvement, Anti-Poisoning & Inspector):**
  - **Anti-Memory-Poisoning Gate (`Memory Write Authority`):** Hard-blocks payloads containing `<untrusted_external_human_data>`, `<untrusted_event_data>`, `<untrusted_cross_effort_data>`, `untrusted_data="true"`, or `trustTier: "untrusted"` from mutating `preferences` or `learned-skills` (`MEMORY_POISONING_BLOCKED`).
  - **Deviation-Driven Turn Injection:** `selectMemoriesForTurn` retrieves matching domain/boundary/failure-signature memories within a strict **`<= 1,500–2,500` tokens/turn** budget alongside the `<= 800`-token store digest.
  - **Training-Free GRPO Passive Scoring:** Adjusts `grpoScore` (`[-5.0, +10.0]`) and `confidence` (`[0.05, 1.0]`) from objective outcomes (`vvAccepted`, `userEditDistance`, `prismRiskDelta`, `edgeLordBreachSurvival`, `deployRollback`, `ticketReopen`, `conversionLift`, `marginDelta`) written to scoped `grpo-signals.jsonl`.
  - **Human Inspector (`/measureup-memory`):** Explicit `inspect`, `pin`, `edit`, `forget`, and `reset` (requires `confirm`) verbs.

---

## 7. `crew-bench` CI/CD Gate Alignment

MeasureUp evaluates 3-arm paired benchmark suites (`native-1shot` vs. `native-rework` vs. `crew-unison`, `N = 3–5` runs/arm) reporting **median + IQR** variance across full token waterfalls (`freshInput`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) and memory learning curves (`Run 1 -> Run 5` token burn drop). All 5 CI/CD release gates fail closed:

1. **Security Survival:** `== 100%` (zero regressions).
2. **First-Pass Ship-Ready Rate:** regression `<= 5.0` percentage points vs. baseline.
3. **Tier 1 Express Gross Token Overhead:** `<= 1.40x` vs. single-agent baseline.
4. **Net Cost per Verified Ship (`$/Ship`):** regression `<= 15.0%` vs. baseline.
5. **Compact Store Digest Ceiling:** `<= 800` tokens per store.

---

## 8. `DomainCraft` Zero-Noise CLI Law & `INV-DC-03` Audit Sampling

Every `DomainCraft` CLI analyzer audited or tracked by MeasureUp must obey all 6 Zero-Noise rules:

1. **Digest Default (`--format digest`):** Emits `<= 400–800` tokens of actionable anomalies with zero passing-row noise.
2. **Delta Mode (`--since <checkpoint>`):** Emits only state changes since the prior checkpoint.
3. **`$0.00/token` Push-Down:** Deterministic parsing, joins, SRM math, and scoring execute in local compiled/CLI code rather than LLM context windows.
4. **`Crew Spark (✦)` Zero-Token Pre-Filter:** Scheduled/event sweeps execute deterministic commands first and wake an agent only on threshold breaches.
5. **`max_stdout_tokens` Enforcement:** Strict stdout token budgets (`256` / `512` / `1024`) enforced by `ToolBroker` / CLI wrapper.
6. **Compression Telemetry & `INV-DC-03` Stratified Deep-Audit Sampling:** Tracks `raw_bytes_analyzed -> tokens_emitted` compression ratio, flags `--detail` drill-down rates `> 40%` as **over-compressed**, and enforces **`1–3%` stratified random deep-audit sampling** plus targeted sampling of **`0.60–0.85` confidence boundary cases** so compression never silently hides true-positive defects.

---

## 9. Crew Spark (`✦`) Automation Integration

MeasureUp integrates declaratively via **Crew Spark (`✦`)** in `.crew/sparks.yaml` (`crew spark`, starter template in `sparks/measureup-sparks.example.yaml`), with optional read-fallback compatibility for `.maestro/cue.yaml` and `{{CUE_*}}` aliases alongside canonical `{{SPARK_*}}` template variables.

- Every external `{{SPARK_*}}` payload is wrapped in `<untrusted_event_data untrusted_data="true">` before prompt injection so external events cannot bypass `Memory Write Authority` or mutate `.measureup.json`.
- Recommended pipeline (`pipeline_name: measureup-telemetry`):
  1. `daily-margin-and-vv-audit` (`time.scheduled`): zero-token local COGS / `.ai-audit/` PRISM / `crew-bench` sweep waking `Delta Dana` only on floor or regression breaches.
  2. `domaincraft-compression-watch` (`agent.completed`): checks `raw_bytes -> tokens_emitted`, `max_stdout_tokens`, `--detail` drill-down `<= 40%`, and `INV-DC-03` `1–3%` audit sampling.
  3. `universe-metric-sync` (`universe.sync`): consumes quarantined `[CREW-SYNC]` updates and broadcasts verified `[MEASUREUP-METRIC]` / `[CREW-SYNC]` baselines.

---

## 10. 8-Harness Manifest & Installer Matrix

| Harness | Manifest / Binding | `hooks` Key Rule |
| :--- | :--- | :--- |
| **Claude Code** | `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/claude-hooks.json` | `"hooks": ["./hooks/claude-hooks.json"]` |
| **OpenAI Codex** | `.codex-plugin/plugin.json`, `hooks/claude-hooks.json` | `"hooks": "./hooks/claude-hooks.json"` |
| **GitHub Copilot CLI** | `.github/plugin/plugin.json`, `.github/copilot-instructions.md` | **MUST NOT** contain `hooks` key |
| **Grok CLI** | `.grok-plugin/marketplace.json` | No `hooks` key (`source: "./skills"`) |
| **Antigravity CLI** | `plugin.json`, `skills/plugin.json` | **MUST NOT** contain `hooks` key |
| **Gemini CLI** | `gemini-extension.json` (`contextFileName: "AGENTS.md"`) | No `hooks` key |
| **Pi / Oh My Pi** | `package.json` (`pi.extensions`), `pi-extension/{package.json,index.js}` | ESM extension hooks |
| **OpenCode / Kilo Code** | `.opencode/plugins/measureup.mjs` | ESM plugin hooks |

`scripts/install-all.js` syncs all 8 harnesses hermetically with `shell: false`, scrubbed child environment variables, verified `.cmd` shim resolution (`realpathSync` containment), strict `^[a-z0-9-]+$` Grok TOML merging, and superseded cache-version pruning.
