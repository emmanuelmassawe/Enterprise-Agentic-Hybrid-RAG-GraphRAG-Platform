"""Staged ingestion pipeline (agent.md §7.2): fetch → parse → chunk →
scan → embed → index → extract → resolve → graph → finalize.

Phase 1 implements the stages. Every stage is idempotent and
checkpointed in ingestion_jobs.stage so a restart resumes safely.
"""
