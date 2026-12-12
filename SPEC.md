# MeasureUp — Engineering Specification (`SPEC.md`)

## 1. Goal & Scope

**MeasureUp** (`openasocket/MeasureUp`) is a standalone, zero-dependency, 9-harness AI coding agent plugin implementing **Delta Dana** (`dana`, default) ↔ **Delta Dave** (`dave`), the **Growth Squad — Data, Analytics & Unit Economics** pillar of the **13-Persona Universal Crew Universe**.

MeasureUp enforces clean event instrumentation, statistically honest experimentation, margin-positive LLM/cloud unit economics, `crew-bench` CI/CD release gating, and `DomainCraft` zero-noise CLI compression telemetry across all 9 Crew-compatible AI coding harnesses (`Claude Code`, `OpenAI Codex`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`, `Cursor`).

- **Shared Pitch (verbatim across all manifests and `README.md`):**
  `Clean event instrumentation, statistically honest experiments, and margin-positive LLM/cloud unit economics that kill vanity metrics and prove Verified Value.`
- **Visual Posture:** **Dual Adaptive** (**Ledger Light** default / **Terminal Slate Dark**) with **Didot `C✦` / `Crew✦`** house typography harmony and tabular figures (`tabular-nums`).
- **Zero External Runtime Dependencies:** Pure Node.js (`>=18`) built-ins only (`node:fs`, `node:path`, `node:os`, `node:crypto`, `node:zlib`, `node:child_process`, `node:test`, `node:assert`). Zero `dependencies` or `devDependencies` in `package.json`.

---

## 2. Target Repository Layout

```text
MeasureUp/
├── AGENTS.md                                 # <= 110 line core ruleset (byte-for-byte identical to skills/measureup/SKILL.md body)
├── CREW_PROTOCOL.md                          # 13-persona interop, §4.5 dynamic registry, .measureup.json, $CREW_CONFIG_DIR memory, wire envelopes
├── INSTALL.md                                # 9-harness installation guide, CLI flags, standby activation & env vars
├── SPEC.md                                   # This engineering specification
├── README.md                                 # Product documentation, Dual Adaptive visual kit, 3 Gates, 9-harness install guide
├── LICENSE                                   # GNU AGPL-3.0-only (commercial dual-licensing via https://thecrewis.here)
├── crew-persona.json                         # §4.5 self-describing Crew Universe persona manifest (version parity + repo-relative "tooling" discovery)
├── package.json                              # Zero-dependency Node manifest ("name": "measureup", "version": "0.2.4", bin: measureup-sync)
├── plugin.json                               # Root universal plugin manifest (NO hooks key; skills: "./skills", agents: "./agents")
├── gemini-extension.json                     # Gemini CLI manifest (contextFileName: "AGENTS.md")
├── favicon.ico                               # Multi-resolution root favicon (Delta Dana default)
├── .measureup.json                           # Canonical single-owner MeasureUp telemetry, experiment, COGS & compression store
├── .claude-plugin/
│   ├── plugin.json                           # Claude Code manifest ("hooks": ["./hooks/claude-hooks.json"])
│   └── marketplace.json                      # Claude Code marketplace descriptor
├── .codex-plugin/
│   └── plugin.json                           # OpenAI Codex manifest ("skills": "./skills/" only — MUST NOT contain hooks key)
├── .crew/
│   └── sparks.example.yaml                   # Mirror of sparks/measureup-sparks.example.yaml for Crew Spark (✦)
├── .cursor-plugin/
│   ├── plugin.json                           # Cursor manifest ("hooks": "./hooks/cursor-hooks.json", rules/skills/agents)
│   └── marketplace.json                      # Cursor marketplace descriptor ("source": "./")
├── .github/
│   ├── copilot-instructions.md               # GitHub Copilot instructions referencing AGENTS.md & 6 skills
│   ├── plugin/
│   │   └── plugin.json                       # GitHub Copilot CLI manifest (NO hooks key)
│   └── workflows/
│       └── ci.yml                            # Cross-platform CI (5 jobs: Ubuntu/macOS/Windows on Node 22 + Ubuntu on Node 18/20) + npm pack allowlist check
├── .grok-plugin/
│   └── marketplace.json                      # Grok CLI marketplace descriptor ("source": "./")
├── .opencode/
│   └── plugins/
│       └── measureup.mjs                     # OpenCode / Kilo Code ESM plugin adapter (active full default)
├── lib/
│   ├── auto-update.js                        # Solo 24h daily auto-updater with CrewFlashMob deferral, atomic 0o600 state, wx lock & hardened HTTPS/git sync
│   └── fs-safe.js                            # Shared O_NOFOLLOW bounded reads, ancestor/tree symlink checks & atomic writes
├── pi-extension/
│   ├── package.json                          # { "type": "module" }
│   └── index.js                              # Pi / Oh My Pi TUI status strip, /measureup commands & live context (active full default)
├── rules/
│   └── measureup.mdc                         # Cursor lazy-loaded MDC rule (alwaysApply: false)
├── agents/
│   ├── measureup.md                          # Full operator subagent (Delta Dana / Delta Dave, sole writer of .measureup.json, maxTurns: 500)
│   └── measureup-auditor.md                  # Read-only tracking, experiment, COGS, crew-bench & compression auditor subagent (maxTurns: 500)
├── skills/
│   ├── measureup/{SKILL.md,agents/openai.yaml}            # Core Grounded Candor, 4-step Pre-Ship Evidence Ladder & 3 Gates (body === AGENTS.md)
│   ├── measureup-track/{SKILL.md,agents/openai.yaml}      # Branch 1: Event Instrumentation, Schema Taxonomy & Tracking Hygiene
│   ├── measureup-experiment/{SKILL.md,agents/openai.yaml} # Branch 2: A/B Statistical Rigor, Power/MDE, SRM, Cohorts & crew-bench Inference
│   ├── measureup-economics/{SKILL.md,agents/openai.yaml}  # Branch 3: LLM/Cloud COGS, Gross Margin, VV, crew-bench CI/CD & DomainCraft Law
│   ├── measureup-report/{SKILL.md,agents/openai.yaml}     # Canonical [MEASUREUP-METRIC], [CREW-PUSHBACK], [CREW-SYNC], [MEASUREUP-BRIEF] & inbox/Spark wiring
│   └── measureup-memory/{SKILL.md,agents/openai.yaml}     # Unified $CREW_CONFIG_DIR 3-Tier Memory Inspector (inspect|pin|edit|forget|reset)
├── connectors/
│   ├── mcp-templates.js                      # Read-only MCP template validator, single-statement SELECT/LIMIT SQL guard & <untrusted_external_human_data> fencer
│   └── templates/                            # Declarative INV-16 env-var-only templates: posthog, amplitude, mixpanel, stripe-billing, sql-warehouse
├── engine/
│   ├── pricing-store.js                      # Offline SHA-256-verified $CREW_CONFIG_DIR/datasets/{litellm-model-pricing,cloud-pricing} loader + built-in fallback
│   ├── stats-margin.js                       # Local deterministic power-srm (+ O'Brien-Fleming --looks & Foundry bridge), cuped, cohort, cogs, bench-audit CLI
│   └── track-audit.js                        # Gate 1 (Instrumented-Clean) scan-code & audit-events schema/idempotency/PII-PAN hard-block CLI
├── hooks/
│   ├── activation.js                         # Standalone silent standby default (0B until /measureup <prompt>, /measureup on, /crew on, or env opt-in)
│   ├── lib.js                                # Level/persona normalization, atomic session state, stdin reader, tooling lazy-load & rules loader
│   ├── tooling.js                            # Tri-state (auto|enabled|disabled) SlopTimize & CrewGraph policy parity, Option A ownership handoff, O_NOFOLLOW prompts & 0B standby
│   ├── ensemble.js                           # §4.5 dynamic N-persona discovery + 13-persona CREW_PIPELINE_ORDER leader election & domain-routed banners
│   ├── ledger.js                             # Sole-owner .measureup.json I/O, RT-GATE-01 censorship, stats/COGS/bench/compression math
│   ├── memory.js                             # Unified $CREW_CONFIG_DIR 3-Tier Memory, Compartment Wall, Anti-Poisoning & GRPO
│   ├── guard.js                              # PreToolUse security, ownership, privacy, memory-authority & paranoid gatekeeper
│   ├── prompt.js                             # UserPromptSubmit router (/measureup, /delta, /dana, /dave, /measureup-memory, /crew)
│   ├── session-start.js                      # SessionStart (0B in standalone standby; when active: <= 800 tok digest + deviation-driven memory injector)
│   ├── subagent-start.js                     # SubagentStart (0B in standby / utility subagents; when active: rules + bounded store & memory forwarder)
│   ├── claude-hooks.json                     # Claude Code hook registration (hooks/hooks.json MUST NOT exist)
│   ├── cursor-adapter.js                     # Cursor lifecycle event adapter translating to shared MeasureUp hooks
│   └── cursor-hooks.json                     # Cursor hook registration pointing to hooks/cursor-adapter.js
├── scripts/
│   ├── antigravity-mode.js                   # Antigravity 1x skills vs 4x agents mode switcher & ~/.gemini/GEMINI.md fenced rule sync
│   ├── build-assets.js                       # Zero-dependency SVG/PNG/ICO/ICNS visual brand generator (--svg-only preserves bespoke PNGs)
│   ├── codex-config.js                       # Safe legacy Codex features.multi_agent migration via Codex app-server
│   ├── cursor-sync.js                        # Cursor plugin/rules/agents/hooks.json sync & standalone skill pruning
│   ├── install-all.js                        # Hardened hermetic 9-harness installer (shell:false, .cmd shim check, cache pruning, §4.5 registry)
│   └── install-tools.js                      # Opt-in cross-platform local analytics & code-graph CLI installer (duckdb, jq, uv, scipy, statsmodels, crew-graph; shell:false)
├── sparks/
│   └── measureup-sparks.example.yaml         # Copy-ready Crew Spark (✦) starter for .crew/sparks.yaml
├── assets/                                   # 59 files (+ root favicon.ico = 60 total) in Ledger Light & Terminal Slate Dark for Dana & Dave
│   ├── logo{,-dark}.{svg,png}
│   ├── hero{,-dark}.{svg,png}
│   ├── hero-dual{,-dark}.png
│   ├── dana{,-dark}.{svg,png}, dana-sticker.png
│   ├── dave{,-dark}.{svg,png}, dave-sticker.png
│   ├── badge{,-dark,-dave,-dave-dark}.{svg,png}
│   ├── seal{,-light,-dark,-dana,-dana-light,-dana-dark,-dave,-dave-light,-dave-dark}.{svg,png}
│   ├── favicon.ico
│   └── icons/                                # apple-touch-icon, favicon-{16,32,48}, icon-{192,512,1024}, icon-{dana,dave}-512, dave-icon-512, dave-favicon.ico, measureup.icns
└── test/
    ├── activation.test.js                    # Standalone silent standby, one-shot, /crew on & utility-subagent tests
    ├── antigravity-mode.test.js              # Antigravity 1x skills vs 4x agents rollback & GEMINI.md fence tests
    ├── context-budget.test.js                # Automated context-cost, 0B standby, tooling path, shell:false, CDP & zero-home-path guardrails
    ├── cursor.test.js                        # Cursor manifests, cursor-adapter.js, hooks.json merge & ensemble tests
    ├── hardening.test.js                     # RT-GATE-01 multi-view decoding, lib/fs-safe.js symlink/atomic & guard hostile tests
    ├── harness-targeting.test.js             # --harness / --harnesses filtering, isolation & invalid-flag rejection tests
    ├── hooks.test.js                         # Unit & hostile tests for lib, ensemble, ledger, guard, prompt
    ├── install-tools.test.js                 # Cross-platform local CLI installer (--check, --dry-run, --no-sudo, shell:false, env scrubbing) tests
    ├── mcp-connectors.test.js                # Read-only MCP template schema, INV-16 auth, SQL guard, enclave & fencing adversarial tests
    ├── memory.test.js                        # Hermetic tests for $CREW_CONFIG_DIR 3-Tier Memory, Compartment Wall & GRPO
    ├── portable.test.js                      # 9-harness manifests, pitch parity, asset binary headers, forbidden tokens & §4.5 installer tests
    ├── stats-margin.test.js                  # power-srm, O'Brien-Fleming --looks, Foundry bridge, cuped, cohort, cogs, bench-audit & enclave tests
    ├── svg-xml.test.js                       # SVG well-formedness & zero-external-fetch verification
    ├── tooling.test.js                       # SlopTimize & CrewGraph CLI flags, Option A ownership handoff, hooks/tooling.js parity, lazy-load & clean opt-out tests
    └── track-audit.test.js                   # Gate 1 scan-code, audit-events, HARD_BLOCK redaction, <= 8 KiB cap & .local/ artifact tests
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
| `unitEconomics` | `object` | Per-unit COGS, local control-plane savings, cross-family catch rate, `INV-LLM-07` churn & VV ledger (`currency`, `revenuePerUnitUsd`, `llmCogsPerUnitUsd`, `cloudCogsPerUnitUsd`, `grossMarginPct`, `marginPositive`, `marginStatus`, `verifiedValueTotal`, `totalSpendUsd`, `vvPerDollar`, `vvPerMillionTokens`, `localControlPlaneTokens`, `estimatedHarnessTokensSaved`, `crossFamilyDefectCatchRate`, `watchdogReslices`, `reviewLoopRoundsMedian`, `reviewLoopRoundsMax`, `reviewLoopEscalations`). |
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
5. **`maxStdoutTokens` Enforcement:** Strict stdout token budgets (`256` / `512` / `1024`) enforced by `ToolBroker` / CLI wrapper.
6. **Compression Telemetry & `INV-DC-03` Stratified Deep-Audit Sampling:** Tracks `rawBytesAnalyzed -> tokensEmitted` compression ratio, flags `--detail` drill-down rates `> 40%` as **over-compressed**, and enforces **`1–3%` stratified random deep-audit sampling** plus targeted sampling of **`0.60–0.85` confidence boundary cases** so compression never silently hides true-positive defects.

---

## 9. Crew Spark (`✦`) Automation Integration

MeasureUp integrates declaratively via **Crew Spark (`✦`)** in `.crew/sparks.yaml` (`crew spark`, starter template in `sparks/measureup-sparks.example.yaml`), with optional read-fallback compatibility for `.maestro/cue.yaml` and `{{CUE_*}}` aliases alongside canonical `{{SPARK_*}}` template variables.

- Every external `{{SPARK_*}}` payload is wrapped in `<untrusted_event_data untrusted_data="true">` before prompt injection so external events cannot bypass `Memory Write Authority` or mutate `.measureup.json`.
- Recommended pipeline (`pipeline_name: measureup-telemetry`):
  1. `daily-margin-and-vv-audit` (`time.scheduled`): zero-token local COGS / `.ai-audit/` PRISM / `crew-bench` sweep waking `Delta Dana` only on floor or regression breaches.
  2. `domaincraft-compression-watch` (`agent.completed`): checks `rawBytesAnalyzed -> tokensEmitted`, `maxStdoutTokens`, `--detail` drill-down `<= 40%`, and `INV-DC-03` `1–3%` audit sampling.
  3. `universe-metric-sync` (`universe.sync`): consumes quarantined `[CREW-SYNC]` updates and broadcasts verified `[MEASUREUP-METRIC]` / `[CREW-SYNC]` baselines.

---

## 10. 9-Harness Manifest & Installer Matrix

| Harness | Manifest / Binding | `hooks` Key Rule |
| :--- | :--- | :--- |
| **Claude Code** | `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/claude-hooks.json` | `"hooks": ["./hooks/claude-hooks.json"]` |
| **OpenAI Codex** | `.codex-plugin/plugin.json`, `skills/*/agents/openai.yaml` | **MUST NOT** contain `hooks` key (`"skills": "./skills/"` only; Codex `plugin_hooks` was removed) |
| **GitHub Copilot CLI** | `.github/plugin/plugin.json`, `.github/copilot-instructions.md` | **MUST NOT** contain `hooks` key |
| **Grok CLI** | `.grok-plugin/marketplace.json` | No `hooks` key (`"source": "./"`) |
| **Antigravity CLI** | `plugin.json` (root only; `skills/plugin.json` MUST NOT exist) | **MUST NOT** contain `hooks` key (`1x` skills mode default via `scripts/antigravity-mode.js`) |
| **Gemini CLI** | `gemini-extension.json` (`contextFileName: "AGENTS.md"`) | No `hooks` key |
| **Pi / Oh My Pi** | `package.json` (`pi.extensions`), `pi-extension/{package.json,index.js}` | ESM extension hooks (`~/.pi/agent/extensions/measureup/`, `~/.omp/agent/extensions/measureup/`) |
| **OpenCode / Kilo Code** | `.opencode/plugins/measureup.mjs` | ESM plugin hooks (bundle copied to `~/.config/opencode/measureup/` + atomic regular-file re-export shim at `~/.config/opencode/plugins/measureup.mjs`) |
| **Cursor** | `.cursor-plugin/plugin.json`, `.cursor-plugin/marketplace.json`, `rules/measureup.mdc`, `hooks/{cursor-adapter.js,cursor-hooks.json}` | `"hooks": "./hooks/cursor-hooks.json"` (merged idempotently into `~/.cursor/hooks.json` via `scripts/cursor-sync.js`) |

`scripts/install-all.js` (`npm run sync` / `measureup-sync`) syncs all 9 harnesses hermetically (including `engine/`, `connectors/`, and `hooks/tooling.js` in `SYNC_ITEMS`) using `lib/fs-safe.js` (`O_NOFOLLOW`, ancestor/tree symlink rejection, atomic sibling-temp writes), `shell: false` with scrubbed child env vars, verified `RT-GATE-10` `.cmd` shim resolution (`realpathSync` containment), strict `^[a-z0-9-]+$` Grok TOML merging, safe Codex `features.multi_agent` migration (`scripts/codex-config.js`), superseded cache-version pruning, per-harness failure isolation, optional `crew-persona.json` `"tooling"` path validation, and §4.5 atomic drop-in registration into `$CREW_CONFIG_DIR/registry/{personas/measureup.json,presence.jsonl}` (stripping both `installerTargets` and `tooling` from the drop-in descriptor for Rust `#[serde(deny_unknown_fields)]` compatibility). Supported CLI flags include `--dry-run`, `--json`, `--harness` / `--harnesses`, `--pull` (opt-in; off by default) / `--no-pull`, `--mirror-skills`, `--antigravity-mode=<skills|agents>` (`--antigravity-skills` / `--antigravity-agents`), and `--sloptimize[=auto|enabled|disabled]` / `--graph-nav[=auto|enabled|disabled]`.

---

## 11. Local Deterministic Engines, Offline Datasets, MCP Connectors & Tooling Discovery

1. **Deterministic Experiment, Cohort, COGS & `crew-bench` Engine (`engine/stats-margin.js`):**
   - `power-srm`: sample size, two-proportion lift + 95% CI, chi-square SRM (`p >= 0.01`), O'Brien-Fleming sequential alpha-spending bounds (`--looks <k>/<K>`), and Crew Foundry `ab_power_srm_calc` WASM bridge with local JS fallback (`--local-only`).
   - `cuped`: paired variance reduction from `(arm, preMetric, postMetric)` JSON/CSV inputs with clean zero-variance fallback.
   - `cohort`: local Day-1/7/30 retention + median/IQR via DuckDB (`-readonly`) or pure-JS fallback (`--pure-js`), writing full CSV tables to `.local/` (or contained `--out` via `O_NOFOLLOW`).
   - `cogs`: full LLM token waterfall (`freshInput`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) + cloud compute/storage/egress COGS, cache-write/retry bleed forensics, `$0.00` local control-plane attribution, `$/Ship`, `VV/$`, and read-only `.ai-audit/` & Crew SQLite ledger ingestion.
   - `bench-audit`: 3-arm paired `crew-bench` (`N >= 3`) release-gate evaluator, `INV-LLM-07` churn check, `DomainCraft` compression / `INV-DC-03` audit sampling, and `--spark-delta` `NO_CHANGE` pre-filter.
   - **Hard caps & `--enclave`:** Scrubbed JSON stdout/stderr strictly `<= 8192` UTF-8 bytes (`8 KiB`); full tables only in `.local/` or contained `--out`; `--enclave` forbids outbound network I/O and blocks DuckDB `INSTALL`/`LOAD`, writable `ATTACH`, `SET`/`PRAGMA`/`CALL`, `CREATE SECRET`, out-of-`.local/` `COPY TO`, and HTTP/S3 URIs.
2. **Gate 1 Event-Schema & Telemetry-Leak Auditor (`engine/track-audit.js`):**
   - `scan-code <path>` (`.js/.ts/.tsx/.jsx/.py/.rs/.go` emitters) and `audit-events <jsonl>` (bounded `O_NOFOLLOW` up to 10,000 lines) verify `snake_case` `object_action` names, integer `schemaVersion >= 1`, non-empty `idempotencyKey`, duplicate-retry rate, silent-drop empty `catch {}`, React `useEffect` double-fire hazards, and recursive PII/CUI/PHI/PAN/secret leak scanning.
   - Any PII/CUI/PHI/PAN/secret leak triggers `gate="HARD_BLOCK"` (`safeGateNonOverridable: true`), never echoes raw leaked values, caps JSON stdout strictly at `<= 8192` bytes, writes full redacted findings to `.local/`, and prepares a `< 4096B` LF-only `.rainmaker-inbox.jsonl` `P0-MUST-FIX` proposal (written only with `--emit-inbox`).
3. **Offline Pricing Datasets (`engine/pricing-store.js`):**
   - Loads `$CREW_CONFIG_DIR/datasets/litellm-model-pricing/` and `$CREW_CONFIG_DIR/datasets/cloud-pricing/` locally with fail-closed SHA-256 verification (`current.json`), `O_NOFOLLOW` path containment, optional read-only `crew datasets query` delegation (forwarding `--enclave`, `shell: false`, scrubbed env), and compact built-in fallback catalogs. Zero raw pricing tables are embedded in `skills/`, `agents/`, `rules/`, or `AGENTS.md`.
4. **Read-Only MCP Connector Templates (`connectors/mcp-templates.js`, `connectors/templates/*.json`):**
   - Declarative read-only templates for `posthog`, `amplitude`, `mixpanel`, `stripe-billing`, and `sql-warehouse` (`Postgres` & `BigQuery`).
   - Enforces `readOnly: true`, `enclaveAllowed: false`, `INV-16` env-var-only auth (zero embedded credentials), single-statement `SELECT` / `WITH ... SELECT` with `LIMIT <= 500` (`--check-sql`), `<= 8192`-byte default payloads wrapped in `<untrusted_external_human_data>`, and `--enclave` fail-closed blocking.
5. **Persona `"tooling"` Discovery (`crew-persona.json`), Opt-In CLI Installer (`scripts/install-tools.js`) & `hooks/tooling.js` Parity:**
   - `crew-persona.json` declares repo-relative `"tooling"` metadata (`schemaVersion: 1`, `engine`, `trackAuditor`, `toolInstaller`, `connectorsDir`, `datasets: ["litellm-model-pricing", "cloud-pricing"]`, `foundryBuiltins: ["ab_power_srm_calc"]`).
   - `scripts/install-tools.js` (`--check`, `--dry-run`, `--category`, `--tools`, `--platform`, `--arch`, `--no-sudo`, `--fail-fast`, `--json`) installs optional `core` (`duckdb`, `jq`), `python-stats` (`uv`, `scipy`, `statsmodels`), and `graph` (`crew-graph` from `openasocket/crew-graph` via SHA-256-verified prebuilt release or `cargo` fallback, deferring to `crew-flashmob` when `$CREW_CONFIG_DIR/graph-owner.json` declares `owner: "crew-flashmob"`) tools only on explicit invocation with `shell: false` (zero remote pipe-to-shell) and scrubbed loader/shell env vars.
   - `hooks/tooling.js` enforces tri-state SlopTimize/CrewGraph parity (`.crew/graph.json` -> `.propellerhead-graph/graph.json` -> `rustygraphify-out/graph.json` read-only fallback) with Option A ownership handoff and `0`-byte standby output, and `test/context-budget.test.js` automatically guards every context-cost, standby-zero, path-containment, `shell: false`, Chrome/CDP keychain, zero-hardcoded-home-path, and CrewFlashMob v0.8.8 turn-cap floor (`hardMax=500`: `maxTurns >= 500` primary/worker, `>= 350` read-only auditor/verifier/reviewer, zero soft tool-call caps) invariant on `npm test`.

---

## 12. Git Commit Trailer & Release Notes Policy

1. **Mandatory `Crew:` Git Commit Trailer:** Every git commit made by MeasureUp MUST end with the single-line `Crew:` trailer (`Crew: MeasureUp <https://thecrewis.here/measureup>`, `Crew: MeasureUp (<short-skill>) <https://thecrewis.here/measureup>`, or `plan.gitTrailer` during a FlashMob run), skipped ONLY if explicitly opted out via `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` / `$CREW_CONFIG_DIR/registry.json`.
2. **Structured Commit Body:** Every git commit MUST pair its subject line with a concise bulleted body summarizing what changed and how it was verified before the `Crew:` trailer (never bare 1-line commits without context).
3. **Explicit Written Release Notes:** Every annotated tag and GitHub Release MUST supply explicit written Markdown release notes (`gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` or `--notes-file`) covering `## What's Changed`, highlights, commits included, verification results, and a `**Full Changelog**` compare link — NEVER bare `gh release create --generate-notes`.
