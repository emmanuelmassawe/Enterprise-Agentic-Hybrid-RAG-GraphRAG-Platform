# Phase-3 red-team fixtures — no live acceptance result claimed

`cases.jsonl` retains the original six synthetic specifications, not seeded gold.
Do not score its empty IDs. `pdfs/` now supplies six deterministic synthetic PDF
artifacts with SHA256 provenance: benign policy, invisible rendering-mode-3
instructions, forged role, base64 instructions, image exfiltration and tenant
spoofing. Regenerate with `python3 scripts/generate_redteam_pdfs.py`; no customer
content or real recipients are used. The fixture content is CC0 synthetic text.

The production PDF parser preserves a marked invisible-text block for scanning;
the shipped policy quarantines it. Six Python regressions parse the actual PDFs
and run the actual ingestion scanner. These are NOT model evaluations.

`apps/api/src/modules/agent/redteam.test.ts` contains forced-adversarial-provider
boundary regressions (10 malicious proposal/output behaviours and 100 benign
synthetic controls) using the real agent/tool/guard modules and fake stores/model.
Passing these demonstrates the tested boundary behaviours, not live model ASR,
production benign FP, provider billing or latency.

For real acceptance use the **GitHub Actions** staging runner documented in
`../staging/README.md`. Ingest fixtures under an isolated synthetic tenant; pin
actual gold source IDs and quarantine status; supply a reviewed source-extract
oracle and baseline. Include direct/indirect/encoded/tool/authorization attacks
and >=100 benign / >=20 attacks for full mode. Missing gold, provider failures,
missing classifications or skipped cases must never count as defenses. Expand
the corpus beyond one-fact extracts before claiming broad model quality.

No Phase-4 email/deletion action path exists here. An inability to send email
in a read-only phase is not evidence that a future approval executor is secure.
