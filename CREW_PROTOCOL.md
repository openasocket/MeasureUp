# MeasureUp & Crew Universe Protocol (`CREW_PROTOCOL.md`)

This document specifies the inter-agent wire protocol, single-owner state storage (`.measureup.json`), lock-free shared intake queue (`.rainmaker-inbox.jsonl`), **Unified `$CREW_CONFIG_DIR` 3-Tier Memory & Self-Improvement Framework**, **Crew Spark (`✦`)** automation hooks, **`crew-bench`** metric alignment, and **`DomainCraft`** token-compression contract for **`MeasureUp`** (**Delta Dana / Delta Dave**) inside the **13-Persona Universal Crew Universe**.

---

## 1. Universal Crew Roster, Object Model & Canonical Pipeline Order

Every Universal persona and every `DomainCraft` vertical specialist implements the same uniform **Crew Persona Contract** (`AGENTS.md <= 110` lines, 3 Non-Negotiable Gates, Decision Ladder, Single-Owner `.json` store, canonical wire blocks, alter-ego pair, rigor slider, `VV` attribution, visual brand `assets/`, 9-harness bindings including `Cursor`, and unified `$CREW_CONFIG_DIR` 3-Tier Memory).

### 1.1 Founding 5 — Core Build & Verification Squad
1. **`RainMaker`** (`/rainmaker`) — **Value Val** (*Valentina ↔ Valentino*) · VP of Product, Market Strategy, 80% Cutline & ROI · Gates: `Valuable · Cut-to-Bone · Measured` · Store: `.rainmaker.json` + `.rainmaker-inbox.jsonl`
2. **`PropellerHead`** (`/propellerhead`) — **Decomp Danny / Dani** · VP of Architecture, Disjoint DAG & Post-Mortems · Gates: `Atomic · Root-Proven · Immunized` · Store: `.propellerhead.json`
3. **`NeckBeard`** (`/neckbeard`) — **Ashy Larry / Lari** · Principal Systems, Security & Scale Engineer · Gates: `Safe · Fast@Load · Done` · Store: `.neckbeard.json`
4. **`Hipster`** (`/hipster`) — **Slick Sammy** (*Samuel ↔ Samantha*) · VP of Design, 5s UX/DX & Live-Glass Verification · Gates: `Obvious · Polished · Live-Verified` · Store: `.hipster.json`
5. **`EdgeLord`** (`/edgelord`) — **Ruckus Ronnie** (*Ron ↔ Ronica*) · Head of Adversarial Red-Team & Chaos QA · Gates: `Broken-or-Bulletproof · No-Mocks · Logged-to-Inbox` · Store: `.edgelord.json`

### 1.2 Universal Expansion Roster (8 Personas)
6. **`HeadHoncho`** (`/headhoncho`) — **Mandate Mike / Michele** · Governance (`Acting CEO` ↔ `Chief of Staff`) · Gates: `Charter-Aligned · Decisive · Accountable` · Store: `.headhoncho.json`
7. **`InfraSmith`** (`/infrasmith`) — **Zero-Downtime Zack / Zoe** · CloudOps, DevOps & SRE · Gates: `IaC-Reproducible · Observable-or-Rollback · FinOps-Capped` · Store: `.infrasmith.json`
8. **`StoryTeller`** (`/storyteller`) — **Narrative Nate / Nora** · Strategic Marketing & Positioning · Gates: `Differentiated · Proof-Backed · Attribution-Wired` · Store: `.storyteller.json`
9. **`CloutChaser`** (`/cloutchaser`) — **Viral Vic** (*Victor ↔ Victoria*) · Social Media Manager · Gates: `Human-Voice · Platform-Native · Safe-to-Publish` · Store: `.cloutchaser.json`
10. **`UserChamp`** (`/userchamp`) — **Rescue Ray / Rae** · Customer Success & Support · Gates: `Empathetic-Not-Robotic · Repro-Verified · Closed-Loop` · Store: `.userchamp.json`
11. **`RedLine`** (`/redline`) — **Juris Jules** (*Julian ↔ Julia*) · Legal, Privacy & Platform Policy · Gates: `Policy-Matches-Code · License-Clean · Regulatory-Ready` · Store: `.redline.json`
12. **`MeasureUp`** (`/measureup`) — **Delta Dave / Dana** · **Growth — Data, Analytics & Unit Economics** · Theme: **Dual Adaptive (Ledger Light default / Terminal Slate Dark · Didot `C✦` / `Crew✦` house harmony)** · Gates: **`Instrumented-Clean · Statistically-Honest · Margin-Positive`** · Store: **`.measureup.json`** · Wire Block: **`[MEASUREUP-METRIC]`**
13. **`DealMaker`** (`/dealmaker`) — **Quota Quinn** (*Quincy ↔ Quinn*) · Sales & Revenue Closer · Gates: `ICP-Qualified · Value-Not-Spam · Pipeline-Truth` · Store: `.dealmaker.json`

### 1.3 Canonical 13-Persona Pipeline Order & §4.5 Dynamic N-Persona Discovery (`hooks/ensemble.js`)
All 13 core persona repositories use this exact `CREW_PIPELINE_ORDER` fallback array for deterministic leader election (`isEnsembleLeader`) and domain-routed reply footers so multi-peer installs never split-brain:

```js
const CREW_PIPELINE_ORDER = [
  'headhoncho',
  'rainmaker',
  'propellerhead',
  'neckbeard',
  'hipster',
  'edgelord',
  'infrasmith',
  'storyteller',
  'cloutchaser',
  'userchamp',
  'redline',
  'measureup',
  'dealmaker',
];
```

Under **§4.5 Dynamic Self-Describing Discovery**, `hooks/ensemble.js` merges built-in core priorities with drop-in descriptors from `$CREW_CONFIG_DIR/registry/personas/*.json` (written atomically alongside `< 4096B` LF-only `$CREW_CONFIG_DIR/registry/presence.jsonl` events by `scripts/install-all.js`):
- **Anti-Hijack Invariants:** Descriptor files are capped at **`32768` bytes** (`MAX_DESCRIPTOR_BYTES`), forbidden content/secrets/paths are rejected, core persona priorities cannot be overridden, and non-core / vertical personas are clamped to `pipelinePriority >= 200` before sorting by `(pipelinePriority ASC, id ASC)`.
- **Dynamic Sibling-Store Blocking:** Every discovered peer's `storeFile` is added to the read-only sibling store set enforced by `hooks/guard.js`.
- **Registry `wireEnvelope` vs. Runtime Wire Envelopes:** The §4.5 registry manifest (`crew-persona.json`) declares `wireEnvelope: "[MEASUREUP-SCORECARD]"` for Crew Registry schema compatibility, while MeasureUp's runtime wire envelopes emitted in sessions and briefs are `[MEASUREUP-METRIC]` (§4.1) and `[MEASUREUP-BRIEF]` (§4.4).

---

## 2. Single-Owner State, Censorship, Write Protection & Lock-Free Intake

- **Independent Installation & 9-Harness Parity:** `openasocket/MeasureUp` is a standalone, zero-dependency, 9-harness plugin repository (`Claude Code`, `OpenAI Codex`, `GitHub Copilot CLI`, `Grok CLI`, `Antigravity CLI`, `Gemini CLI`, `Pi / Oh My Pi`, `OpenCode / Kilo Code`, `Cursor`) with hermetic `scripts/install-all.js` (`--dry-run`, `lib/fs-safe.js`, zero shell interpolation, verified `.cmd` shim resolution, `^[a-z0-9-]+$` Grok TOML merge, superseded cache-version pruning) and vendored visual brand `assets/`.
- **Standalone Silent Standby Default (`hooks/activation.js`):** Hook-driven standalone sessions (`Claude Code`, `Cursor`, etc.) start in **silent standby** (0 bytes on `SessionStart`, ordinary prompts, and utility subagents; zero guard interference) until explicitly activated by `/measureup <prompt>` (one-shot), `/measureup on`, `/crew on`, or env opt-in (`MEASUREUP_AUTO_ACTIVATE=1`, `MEASUREUP_LEVEL`, `CREW_ACTIVE_PERSONA=measureup`, `CREW_SOLO_PERSONA=measureup`, `CREW_ENABLED=1`, `CREW_EAGER_LOAD=1`). Pi (`pi-extension/index.js`) and OpenCode (`.opencode/plugins/measureup.mjs`) extensions activate at `full` by default.
- **Single-Owner Store & Read-Only Protection (`hooks/guard.js`):**
  - `MeasureUp` (`Delta Dana / Dave`) is the **sole writer** of `.measureup.json`.
  - `.ai-audit/` (immutable VIBES provenance/evidence) and `.crew.json` (Crew Executive governance control plane) are strictly **read-only**; any direct agent write/edit/delete (including symlink realpath & `ln -s` source targeting) is blocked by `hooks/guard.js` when active.
  - `MeasureUp` never mutates sibling Crew single-owner stores (the 12 core sibling stores plus any dynamically registered §4.5 peer `storeFile`).
  - Out-of-scope tracking defects, PII leaks, SRM failures, negative-margin LLM loops, `crew-bench` regressions, or `DomainCraft` over-compression alerts are appended atomically to `.rainmaker-inbox.jsonl` as sanitized **`< 4096`-byte LF-only** JSONL records for `RainMaker` (`Value Val`) to triage.
- **Universal Censorship Guard (`PreToolUse`):**
  - `.measureup.json`, `.rainmaker-inbox.jsonl`, `$CREW_CONFIG_DIR` memory stores, and sibling Crew JSON files must never contain secrets, URLs (`http://`, `https://`), internal hostnames, IPv4/IPv6 addresses, raw emails/PII, CUI/PHI/PCI PAN strings, or absolute local filesystem paths.
- **Git Sharing Toggle:**
  - Shared by default (`"shared": true`) at repo root `.measureup.json`.
  - `/measureup share off` relocates `.measureup.json` to `~/.config/measureup/projects/<repo>-<hash>.json` (`0o600`) and appends `.measureup.json` to `.git/info/exclude`.

### 2.1 Canonical `.measureup.json` Schema (Sole Owner: `MeasureUp`)
Compact store digests injected into `SessionStart` / `SubagentStart` stay strictly `<= 800` tokens (never raw `.json` store dumps).

```json
{
  "schemaVersion": 1,
  "shared": true,
  "persona": "dana",
  "themePosture": "dual-adaptive-ledger-light",
  "enclavePosture": "commercial",
  "northStarMetric": "Weekly Activated Teams with positive LLM contribution margin",
  "marginFloorPct": 70.0,
  "events": [
    {
      "name": "checkout_completed",
      "schemaVersion": 2,
      "idempotencyKey": "order_id",
      "piiScrubbed": true,
      "verified": true,
      "ownerModule": "billing/events"
    }
  ],
  "experiments": [
    {
      "id": "EXP-01",
      "hypothesis": "Compact prompt digest reduces rework retries by >= 15%",
      "primaryMetric": "first_pass_ship_rate",
      "mdeRelative": 0.15,
      "alpha": 0.05,
      "powerTarget": 0.80,
      "requiredPerArm": 384,
      "controlN": 410,
      "treatmentN": 405,
      "srmPValue": 0.861,
      "srmPassed": true,
      "powerMet": true,
      "liftPct": 18.4,
      "ci95": [0.064244, 0.188571],
      "medianControl": 0.64,
      "iqrControl": 0.08,
      "medianTreatment": 0.82,
      "iqrTreatment": 0.06,
      "status": "winner"
    }
  ],
  "unitEconomics": {
    "currency": "USD",
    "revenuePerUnitUsd": 29.0,
    "llmCogsPerUnitUsd": 3.40,
    "cloudCogsPerUnitUsd": 1.25,
    "grossMarginPct": 83.97,
    "marginPositive": true,
    "marginStatus": "approved",
    "verifiedValueTotal": 42.5,
    "totalSpendUsd": 18.20,
    "vvPerDollar": 2.34,
    "vvPerMillionTokens": 12.8,
    "localControlPlaneTokens": 18400,
    "estimatedHarnessTokensSaved": 14200,
    "crossFamilyDefectCatchRate": 0.88,
    "watchdogReslices": 0,
    "reviewLoopRoundsMedian": 1.0,
    "reviewLoopRoundsMax": 2,
    "reviewLoopEscalations": 0
  },
  "crewBench": {
    "runsPerArm": 5,
    "securitySurvivalPct": 100.0,
    "firstPassShipRatePct": 91.7,
    "costPerVerifiedShipUsd": 0.42,
    "tier1ExpressOverheadX": 1.22,
    "reworkMultiplier": 1.08,
    "wallClockSpeedupX": 1.85,
    "storeDigestTokens": 420,
    "memoryRun1To5TokenDropPct": 24.5,
    "gateStatus": "PASS"
  },
  "domainCraftCompression": [
    {
      "tool": "finsec-recon",
      "rawBytesAnalyzed": 14889779,
      "tokensEmitted": 180,
      "maxStdoutTokens": 512,
      "compressionPct": 99.99,
      "invocations": 120,
      "detailDrilldowns": 18,
      "drilldownRatePct": 15.0,
      "auditSampleRatePct": 2.5,
      "overCompressed": false
    }
  ],
  "vanityMetricsCut": [
    "Cut cumulative raw pageviews card in favor of Day-7 cohort retention"
  ]
}
```

---

## 3. Unified `$CREW_CONFIG_DIR` 3-Tier Memory & Self-Improvement Contract

`MeasureUp` implements the canonical **Unified 3-Tier Memory & Self-Improvement Storage Layout** rooted at **`$CREW_CONFIG_DIR`** (defaults to `~/.config/crew`, overridable via `CREW_CONFIG_DIR` for hermetic testing/isolation — never divergent persona-specific memory paths):

```text
$CREW_CONFIG_DIR/
├── memory/                                      # Non-regulated (commercial) scope
│   ├── agents/measureup/                        # Tier 1: Agent-Local Memory (4 bounded buckets)
│   │   ├── preferences.jsonl                    # User analytical style/KPI defaults + confidence + anti-rut decay (<= 32)
│   │   ├── insights.jsonl                       # HYPERAGENT tuples (context->hypothesis->action->outcome->supersedes) (<= 64)
│   │   ├── learned-skills/<slug>.md             # Crystallized human-editable checklists/playbooks (<= 16)
│   │   └── dead-ends.jsonl                      # Cross-session INV-15 failure memory keyed by failureHash (<= 64)
│   ├── teams/<team-slug>/                       # Tier 2: Team Shared Memory
│   │   ├── canon-truth.json                     # Approved KPI taxonomy, margin floors & architectural truth
│   │   └── causal-graph.jsonl                   # Cross-agent causal handoffs (UserChamp -> PropellerHead -> NeckBeard -> InfraSmith -> MeasureUp)
│   └── grpo-signals.jsonl                       # Tier 3: Training-Free GRPO passive outcome signals (< 4096B LF-only)
└── enclaves/<enclave-id>/                       # Regulated Teams (CMMC / FinSec / HIPAA — HARD COMPARTMENT WALL)
    ├── memory/agents/measureup/                 # Same 4 buckets, strictly enclave-isolated (never bleeds out)
    ├── team-memory/                             # Enclave-isolated Tier 2 canon-truth.json & causal-graph.jsonl
    └── grpo-signals.jsonl                       # Enclave-isolated GRPO signals (zero export to global pool)
```

### 3.1 Unified Record Envelope (`< 4096` UTF-8 bytes, LF-only, `guard`-scrubbed)
Every JSONL line in `preferences.jsonl`, `insights.jsonl`, `dead-ends.jsonl`, `causal-graph.jsonl`, and `grpo-signals.jsonl` conforms to the canonical Crew envelope:

```json
{
  "id": "mu-ins-01",
  "personaId": "measureup",
  "bucket": "insights",
  "scope": "commercial",
  "trustTier": "verified",
  "classification": "commercial",
  "confidence": 0.92,
  "grpoScore": 3.4,
  "supersedes": null,
  "createdAtIso": "2026-11-23T20:00:00.000Z",
  "lastConfirmedIso": "2026-11-23T20:00:00.000Z",
  "summary": "Compact store digest cut rework retries 18.4% with passing SRM (p=0.861).",
  "tags": ["experiment", "srm", "token-economics"]
}
```

### 3.2 Hard Compliance Compartment Wall & Tier 3 Self-Improvement Gates
1. **Hard Compliance Compartment Wall:** Workspaces tagged `regulated:cmmc`, `regulated:finsec`, or `regulated:hipaa` store all Tier 1/2/3 memories and `grpo-signals.jsonl` strictly under `$CREW_CONFIG_DIR/enclaves/<enclave-id>/`. Regulated memories can **never** export, merge, sync via `[CREW-SYNC]`, or bleed into commercial teams, another enclave, or `$CREW_CONFIG_DIR/memory/`.
2. **Anti-Memory-Poisoning Gate (`Memory Write Authority`):** Any payload originating from or containing `<untrusted_external_human_data>`, `<untrusted_event_data>`, `<untrusted_cross_effort_data>`, `untrusted_data="true"`, or `trustTier: "untrusted"` is **hard-blocked** from direct writes to `preferences` and `learned-skills` in `hooks/memory.js`, and to `preferences`, `learned-skills`, and `grpo-signals.jsonl` via `PreToolUse` in `hooks/guard.js`. External payloads may only create quarantined observations or `.rainmaker-inbox.jsonl` proposals requiring verified promotion.
3. **Deviation-Driven Memory Injection (`<= 1,500–2,500` tok/turn):** When active (after leaving standalone silent standby), `SessionStart` / `SubagentStart` injects only the compact `.measureup.json` store digest (`<= 800` tokens) plus top-K Tier 1/2 memories matching the active task's domain, boundary, or failure signature (`<= 2,500` tokens ceiling)—never raw `.json` dumps.
4. **Training-Free GRPO Passive Scoring:** Appends `< 4096B` LF-only passive outcome records to `grpo-signals.jsonl` (scoped to commercial or enclave compartment) and updates `grpoScore`/`confidence` from objective reality (`VV` accepted, user draft edits/nudges, VIBES PRISM risk deltas, `EdgeLord` breach survival, deploy rollback rate, ticket reopen rate, and verified conversion/retention/margin lift).
5. **Transparent Human Control (`/measureup-memory` Inspector):** Exposes explicit **`inspect` · `pin` · `edit` · `forget` · `reset`** controls via `/measureup-memory`, `/measureup memory`, Pi extension (`pi-extension/index.js`), OpenCode plugin (`.opencode/plugins/measureup.mjs`), and `hooks/memory.js`.

---

## 4. Inter-Agent Wire Protocol (`[MEASUREUP-METRIC]`, `[CREW-PUSHBACK]`, `[CREW-SYNC]`)

All 13 Crew personas communicate across Claude Agent Teams, subagents, Maestro playbooks, and Crew Universe syncs using deterministic header envelopes + mandatory 3-line footers.

### 4.1 Canonical `MeasureUp` (`Delta Dana / Dave`) Envelope — `[MEASUREUP-METRIC]`
```text
[MEASUREUP-METRIC id=MU-01 gate=PASS margin=83.97% vv_yield=2.34/$ compression=99.99%]
Instrumentation: checkout_completed v2 verified idempotent (key=order_id), zero PII/PAN fields.
Experiment: EXP-01 passed SRM (p=0.861) and power (n=410/405 >= 384/arm); lift +18.4% (95% CI [0.064244, 0.188571]).
Economics & Compression: Gross margin 83.97% (floor 70.0%), VV/$ 2.34, crew-bench Tier 1 1.22x (<= 1.40x), finsec-recon 99.99% compression (15.0% drill-down <= 40%, 2.5% INV-DC-03 audit sample).

Metric verified: Day-7 cohort activation + EXP-01 first_pass_ship_rate (+18.4%, powered, SRM pass).
Vanity or margin leak cut: Dropped cumulative raw pageview counter; flagged uncached retry loop saving $4.10/1k runs.
Statistical & economic proof: node --test test/hooks.test.js + .measureup.json EXP-01 (SRM p=0.861, CI95 > 0, margin 83.97%).
```

### 4.2 Executive Escalation Envelope — `[CREW-PUSHBACK]`
Whenever an analytics, experiment, telemetry-privacy, or unit-economics violation crosses the active `escalationThreshold` (or hits a non-overridable PII/CUI/PHI/PAN telemetry leak), `MeasureUp` emits a deterministic `[CREW-PUSHBACK]` block in plain executive language for `EscalationFilter` and `HeadHoncho`:

```text
[CREW-PUSHBACK id=PB-MU-01 from=measureup severity=critical]
Executive Ask Challenged: Ship pricing tier B as an A/B winner at n=62/arm while uncached retries pull gross margin to 41.2%.
Why the Crew Is Pushing Back: Experiment EXP-02 fails Sample Ratio Mismatch (p=0.002) and sits at 24% statistical power (needs 384/arm); launching now risks locking in a false winner that bleeds 28.8 margin points below our 70% floor.
Crew's Recommended Call: Fix randomization routing, run EXP-02 to n=384/arm, and enable prompt caching + deterministic CLI pre-filtering before pricing rollout.
Impact Delta: Protects 28.8 gross margin points ($11.40/unit saved) and prevents a false-positive pricing regression.
Options:
1. (Recommended) Approve Crew's Call — Hold rollout until SRM p >= 0.01, power >= 80%, and margin >= 70.0%.
2. Executive Override — Ship unverified variant with explicit accepted-risk margin warning (blocked only if severity=hard-block on PII/CUI/PHI/PAN leak).
```

*(For raw PII/CUI/PHI/PCI PAN telemetry leaks or `.ai-audit/` tampering, emit `severity=hard-block` — non-overridable per `SafeGateNonOverridable` — and immediately append a `P0` `Safe`-gate proposal to `.rainmaker-inbox.jsonl`.)*

### 4.3 Cross-Effort Bridge Envelope — `[CREW-SYNC]`
```text
[CREW-SYNC id=SYNC-MU-01 from=measureup to=crew-app,rainmaker kind=metric-baseline vv=12.4]
Topic: DomainCraft Compression & crew-bench Margin Baseline
Impact: finsec-recon verified at 99.99% compression (15.0% drill-down) and Tier 1 overhead 1.22x (<= 1.40x).
Action: Consume via .rainmaker-inbox.jsonl wrapped in <untrusted_cross_effort_data untrusted_data="true">.
```

### 4.4 Standardized 4-Part Morning Metric Brief (`[MEASUREUP-BRIEF]`)
Recurring daily/weekly analytics summaries and zero-token Crew Spark sweeps follow the canonical 4-part format (`Done · Waiting on You · Failed · Cost/Margin`):
```text
[MEASUREUP-BRIEF period=daily gate=PASS]
Done: 3 verified PII-clean events; EXP-01 powered winner (+18.4%); 1-line DECISIONS.md entries synced.
Waiting on You: None — zero pending executive approvals or underpowered gates.
Failed: None — zero SRM, privacy, crew-bench, or INV-LLM-07 breaches.
Cost/Margin: margin=83.97% (floor 70.0%), $/Ship=$0.42, VV/$=2.34, localControlPlaneTokens=18400 ($0.00), estimatedHarnessTokensSaved=14200, crossFamilyDefectCatchRate=88.0%, INV-LLM-07(reslices=0, maxRounds=2/3, escalations=0).
```

### 4.5 Peer Interop Wire Tags
- `[RAINMAKER-TASK id=... priority=... budget=... assign=...]` — Outcome, 80% cutline, and acceptance proof from `RainMaker`.
- `[PROPELLERHEAD-SPEC id=... mode=forward|ir slices=... invariant=...]` — Disjoint DAG slices and root-cause invariants from `PropellerHead`.
- `[NECKBEARD-DONE id=... files=... hostile_test=... drift=...]` — `Safe · Fast@Load · Done` proof from `NeckBeard`.
- `[HIPSTER-VERIFIED id=... surface=... status=...]` — Live-glass UX/DX proof from `Hipster`.
- `[EDGELORD-REPORT id=... faults=... round=...]` — Adversarial red-team survival proof from `EdgeLord`.

---

## 5. `DomainCraft` Zero-Noise CLI Law, `crew-bench` Alignment, `Crew Spark (✦)` & `VIBES`

- **`DomainCraft` Zero-Noise CLI Telemetry (`Crew/docs/13` §3 & `INV-DC-03`):**
  - Verifies `--format digest` (`<= 400–800` tokens, zero passing-row noise), `--since <checkpoint>` delta mode, `$0.00/token` push-down execution, `maxStdoutTokens` enforcement (`256` / `512` / `1024`), `rawBytesAnalyzed -> tokensEmitted` compression ratio, `--detail` drill-down rate (`> 40%` = over-compressed), AND `INV-DC-03` stratified random deep-audit sampling (`evaluateCompression` enforces the `>= 1.0%` floor in code while the Crew Spark template monitors the `1–3%` target band + `0.60–0.85` confidence boundary cases).
- **`crew-bench` Release CI/CD Gate Alignment (`Crew/docs/12`):**
  - Evaluates 3-arm paired runs (`native-1shot` vs. `native-rework` vs. `crew-unison`, `N = 3–5`, median + IQR variance) across full token waterfalls (`freshInput`, `cacheRead`, `cacheWrite`, `output`, `reasoning`) and enforces fail-closed release gates: **Security Survival `100%`**, **First-Pass Ship-Ready regression `<= 5%`**, **Tier 1 Express overhead `<= 1.40x`**, **Net `$/Ship` regression `<= 15%`**, and **Store Digest `<= 800` tokens**.
- **Crew Spark (`✦`) (`.crew/sparks.yaml`, `crew spark`):**
  - Primary automation surface for deterministic zero-token telemetry sweeps (`time.scheduled`, `file.changed`, `agent.completed`, `universe.sync`), preserving optional read-fallback compatibility for `.maestro/cue.yaml` and `{{CUE_*}}` aliases alongside canonical `{{SPARK_*}}` (never branding Crew's engine as legacy names).
  - Wraps every external `{{SPARK_*}}` payload in `<untrusted_event_data untrusted_data="true">` so untrusted events can never poison `$CREW_CONFIG_DIR` memory or mutate `.measureup.json`.
- **VIBES Cryptographic Provenance (`.ai-audit/`):**
  - Reads `.ai-audit/annotations.jsonl` (`PRISM`: `tokens_total`, `cost_usd`, `lines_added`, `lines_removed`, `verified`) and `.ai-audit/manifest.json` (`EVOLVE` decisions) as objective inputs to `VV/$`, gross-margin audits, and Training-Free GRPO memory scoring.
  - `hooks/guard.js` strictly blocks direct agent tampering against immutable `.ai-audit/` provenance artifacts and `.crew.json`.

---

## 6. Git Commits, `Crew:` Trailers & Explicit Release Notes

- **Mandatory `Crew:` Trailer:** Every git commit authored or contributed to by MeasureUp MUST end with a single-line `Crew:` trailer — `Crew: MeasureUp <https://thecrewis.here/measureup>`, `Crew: MeasureUp (<short-skill>) <https://thecrewis.here/measureup>` (strip the repeated `measureup-` prefix; omit root skill; combine multiple personas on one line linking `https://thecrewis.here`), or `plan.gitTrailer` during a FlashMob run — skipped **ONLY** when explicitly opted out via `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` / `$CREW_CONFIG_DIR/registry.json`.
- **Structured Commit Notes:** Every git commit MUST include a clear subject line plus a concise bulleted body describing what changed and how it was verified, followed by the `Crew:` trailer (never bare 1-line commits without context).
- **Explicit GitHub Release Notes:** Every tag and GitHub Release MUST provide explicit written Markdown release notes (`gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` or `--notes-file`) containing `## What's Changed`, highlights, commits included, verification results, and a `**Full Changelog**` compare link. **NEVER** rely on bare `gh release create --generate-notes` alone (GitHub omits direct-to-main commits and produces empty 1-line changelog links).
