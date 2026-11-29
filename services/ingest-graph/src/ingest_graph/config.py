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

    # AI Gateway caching for deterministic LLM steps (§3.4, §13.1). The header
    # NAME is config because the spec flags it as unverified; ADR-0017 records the
    # open question. ttl 0 means "do not ask the gateway to cache".
    gateway_cache_key_header: str = "cf-aig-cache-key"
    gateway_cache_ttl_s: int = 0

    # Extraction (§7.2 stage 7). Caps, not targets: an uncapped list is how one
    # runaway generation becomes a runaway graph (§20.2).
    extract_batch_size: int = 8
    extract_max_entities: int = 24
    extract_max_relations: int = 24
    extract_min_confidence: float = 0.35
    extract_max_output_tokens: int = 8192

    # Entity resolution (§7.2 stage 8). Under-merging is the default: a merge is
    # irreversible, a missed merge costs one node.
    resolve_similarity_threshold: float = 0.93
    resolve_adjudicate_floor: float = 0.86
    resolve_adjudication_budget: int = 12

    # Stages 7-9 as a unit. Turning this off leaves documents searchable and
    # `graph_pending`, which is the same state a Neo4j outage produces (§7.4:
    # graph failure must not block search) — so it is a safe operator valve.
    graph_stages_enabled: bool = True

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

    # Closed Cypher catalog location (§12.3 rule 3). The Dockerfile sets this to
    # /app/graph; unset means "find graph/ above the service", for local dev.
    graph_dir: str | None = None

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
        """Fail fast listing missing required settings (names only).

        An EMPTY STRING counts as missing. `CF_ACCOUNT_ID=` in a .env file is how a
        half-configured deployment actually arrives, and treating it as present
        would let `build_client` fall back to an in-memory queue — so
        `make rebuild-graph` would report "enqueued" for a message that went nowhere
        (§17 rule 5).
        """
        missing = [n for n in names if not getattr(self, n, None)]
        if missing:
            raise RuntimeError(f"missing required config: {', '.join(missing)}")


def load_settings() -> Settings:
    return Settings()
