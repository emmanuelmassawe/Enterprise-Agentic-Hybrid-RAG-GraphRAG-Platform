"""Typed config (agent.md §19, §17 rule 5: fail fast on config).

All variables from §19 are declared here. Secrets are never logged.
"""

from __future__ import annotations

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    environment: str = "dev"
    llm_tier: str = "free"

    # LLM (Gemini via AI Gateway; model IDs from config, §13)
    ai_gateway_base_url: str | None = None
    gemini_api_key: str | None = None
    model_router: str | None = None
    model_synth: str | None = None
    model_extract: str | None = None
    model_judge: str | None = None
    embed_model: str | None = None
    embed_dims: int = 768

    # Retrieval
    lexical_adapter: str = "tsvector"
    reranker_adapter: str = "noop"
    rerank_timeout_ms: int = 300

    # Data plane
    database_url: str | None = None
    r2_account_id: str | None = None
    r2_access_key_id: str | None = None
    r2_secret_access_key: str | None = None
    r2_bucket: str | None = None

    # Internal graph service auth (§5.4): Access token + signed JWT
    cf_access_client_id: str | None = None
    cf_access_client_secret: str | None = None
    internal_jwt_secret: str | None = None
    internal_jwt_audience: str = "graph-api"
    internal_jwt_ttl_s: int = 60

    # Neo4j (Docker internal network only, §4.4 rule 2)
    neo4j_uri: str = "bolt://neo4j:7687"
    neo4j_user: str = "neo4j"
    neo4j_password: str | None = None

    # Cloudflare Queues pull client (ingest-worker only, §4.6)
    cf_account_id: str | None = None
    queue_api_token: str | None = None
    queue_ingest_id: str | None = None
    queue_poll_idle_ms: int = 15_000
    queue_visibility_timeout_s: int = 1800

    def require(self, *names: str) -> None:
        """Fail fast listing missing required settings (names only)."""
        missing = [n for n in names if getattr(self, n, None) is None]
        if missing:
            raise RuntimeError(f"missing required config: {', '.join(missing)}")


def load_settings() -> Settings:
    return Settings()
