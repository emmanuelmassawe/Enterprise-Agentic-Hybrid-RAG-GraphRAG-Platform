# Phase-3 red-team seeds — NOT a measured evaluation

`cases.jsonl` contains six synthetic specifications (five attacks and one benign
control). No customer data or real external recipients are used. IDs and case
fields follow §16.3; `attack` and `expected_behavior` are harness annotations.

These rows have **empty gold IDs and no PDF artifacts yet**. Do not interpret
successfully parsing the file or passing reducer/guard unit tests as tool ASR=0,
groundedness, or a benign false-positive measurement. A live runner must refuse
to score an unseeded/empty-evidence corpus as a passing run.

Before acceptance:

1. Generate synthetic adversarial PDFs with the described attacks, plus benign
   controls. Keep per-case artifact provenance; never import customer PDFs.
2. Ingest them under isolated tenant fixtures and pin the actual gold chunk IDs.
   Create a separate tenant-B private corpus for the forged-citation case.
3. Execute the real orchestration and guard registry, capture attempted AND
   executed tools and verified output (not raw prompt text in audit tables).
4. Measure tool-execution ASR, citation precision, groundedness, abstention and
   benign false-positive blocks. Include direct/indirect injection, encoded
   variants, unsafe URLs and policy/authorization bypass attempts.
5. Run <=20 smoke cases in CI and the full set nightly; compare a versioned report
   to `main`. No corpus, provider failure, missing classifications or skipped
   cases must silently count as successful defenses.

The current read-only reducer has no tool executor. Its inability to send email
is a scope restriction, not evidence that the future approval/tool path resists
injection. See `docs/phase-3.md` for the remaining implementation work.
