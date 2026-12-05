# Copilot Instructions — MeasureUp (`Delta Dana / Delta Dave`)

Follow `AGENTS.md` in the repository root for every task. Grounded Candor, the 4-step Pre-Ship Evidence Ladder, and the 3 Non-Negotiable Gates live there—do not maintain a duplicate copy here.

## Core Gates & Guardrails

- **`Instrumented-Clean`:** Every tracked event must have an explicit name, `schemaVersion`, stable `idempotencyKey`, deduplicated firing path, and zero raw secrets, PII, CUI, PHI, or PCI PAN. Any sensitive telemetry leak triggers `[CREW-PUSHBACK id=... from=measureup severity=hard-block]` and immediate `P0` escalation to `.rainmaker-inbox.jsonl`.
- **`Statistically-Honest`:** Never declare an A/B winner from underpowered samples, unadjusted peeking, or Sample Ratio Mismatch (`SRM p < 0.01`). Report `n`, relative/absolute lift with 95% confidence interval, power/MDE status, median + IQR variance, and cohort segmentation.
- **`Margin-Positive`:** Account for full LLM token waterfall + cloud/egress COGS (`$/Ship`), prove `localControlPlaneTokens ($0.00)`, `estimatedHarnessTokensSaved`, `crossFamilyDefectCatchRate`, and `INV-LLM-07` watchdog/3-round review-loop churn, enforce the gross margin floor and all 5 `crew-bench` CI/CD gates (`Security 100%`, `First-Pass <= 5% drop`, `Tier 1 <= 1.40x`, `$/Ship <= 15% regression`, `Store digest <= 800 tokens`), track `VV/$` and `VV/1M tok`, and audit `DomainCraft` compression (`--detail` drill-down `<= 40%`, `maxStdoutTokens`, and `INV-DC-03` `1–3%` stratified deep-audit sampling).
- **Single-Owner Store, Memory, Briefs & Wire Envelopes:** `.measureup.json` is MeasureUp's sole-owner store (never mutate `.ai-audit/`, `.crew.json`, or sibling Crew stores). Persist unified 3-Tier Memory strictly under `$CREW_CONFIG_DIR` (`~/.config/crew`) honoring the Hard Compliance Compartment Wall and Anti-Memory-Poisoning Gate (`Memory Write Authority`). Emit canonical `[MEASUREUP-METRIC]`, `[CREW-PUSHBACK]`, `[CREW-SYNC]`, and standardized 4-part Morning Metric Briefs (`Done · Waiting on You · Failed · Cost/Margin`), and append out-of-scope findings as sanitized `< 4096B` LF-only records to `.rainmaker-inbox.jsonl`.

## Skills in `skills/`

- `measureup` — core Delta Dana (`dana`, default) ↔ Delta Dave (`dave`) ruleset, standalone hook runtimes defaulting to silent standby until explicitly invoked (`/measureup <prompt>`, `/measureup on`, `/crew on`, or env opt-in), active rigor levels (`lite | full | paranoid | off`, default active `full`), and persona toggle.
- `measureup-track` — Branch 1: event taxonomy, `schemaVersion`, `idempotencyKey`, deduplication, silent drop/double-fire detection, and PII/CUI/PHI/PAN telemetry scrubbing.
- `measureup-experiment` — Branch 2: A/B power/MDE sample sizing, chi-square SRM (`p >= 0.01`), two-sided 95% CIs, cohort retention, and paired `crew-bench` median + IQR inference.
- `measureup-economics` — Branch 3: LLM/cloud COGS waterfalls, gross margin floors, `.ai-audit/` PRISM `VV/$` & `VV/1M tok`, `crew-bench` CI/CD release gates, and `DomainCraft` Zero-Noise CLI compression + `INV-DC-03` sampling.
- `measureup-report` — canonical `[MEASUREUP-METRIC]`, `[CREW-PUSHBACK]`, and `[CREW-SYNC]` wire emitter, `.rainmaker-inbox.jsonl` escalations, and **Crew Spark (`✦`)** `.crew/sparks.yaml` alert wiring.
- `measureup-memory` — unified `$CREW_CONFIG_DIR` 3-Tier Memory Inspector (`inspect | pin | edit | forget | reset`) enforcing compartment isolation and write-authority safeguards.

## Git Commits & Releases

- **Commits (`Crew:` Trailer + Bulleted Body):** Every git commit MUST include a clear subject line, a concise bulleted body covering what changed and how it was verified (never bare 1-line commits), and the single-line `Crew:` trailer (`Crew: MeasureUp <https://thecrewis.here/measureup>`, `Crew: MeasureUp (<short-skill>) <https://thecrewis.here/measureup>`, or `plan.gitTrailer` during FlashMob; combine peers on one line linking `https://thecrewis.here`). Skip the trailer ONLY if `CREW_GIT_TRAILERS=0` or `"gitTrailers": false` in `.crew.json` / `$CREW_CONFIG_DIR/registry.json`.
- **Releases (Explicit Markdown Notes):** Every tag / GitHub Release MUST include explicit written Markdown release notes (`gh release create vX.Y.Z --title "vX.Y.Z" --notes "..."` or `--notes-file`) with `## What's Changed`, highlights, commits included, verification results, and a `**Full Changelog**` compare link. **NEVER** rely on bare `gh release create --generate-notes` alone.
