# Enterprise Agentic Hybrid RAG + GraphRAG Platform — dev entry points.
# See agent.md §18/§21 and docs/project-status.md; deployment is deferred.

SHELL := /bin/bash
.DEFAULT_GOAL := help

.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "  %-22s %s\n", $$1, $$2}'

# ── JS monorepo ──────────────────────────────────────────────────────────────
.PHONY: install
install: ## Install JS deps (pnpm)
	pnpm install

.PHONY: build
build: ## Build all packages/apps
	pnpm build

.PHONY: lint
lint: ## Lint everything (incl. Python ruff)
	pnpm lint
	$(MAKE) py-lint

.PHONY: typecheck
typecheck: ## Typecheck TS + Python
	pnpm typecheck
	$(MAKE) py-typecheck

.PHONY: test
test: ## Run all unit tests (JS + Python)
	pnpm test
	$(MAKE) py-test

.PHONY: ci
ci: ## Run the full local CI gate (mirrors .github/workflows/ci.yml)
	$(MAKE) lint typecheck test policy-check cypher-lint nginx-test contract-check diagrams-check

# ── Python service ───────────────────────────────────────────────────────────
PY := services/ingest-graph

# How to run a Python entrypoint: prefer uv, then a local venv, then the ambient
# interpreter — the same order `py-install` produces, so `make rebuild-graph` works
# in whichever of the three environments the developer actually has. The venv path
# is emitted RELATIVE to $(PY) because every recipe that uses it cds there first.
PY_RUN := $(shell command -v uv >/dev/null 2>&1 && echo "uv run python" || { test -x $(PY)/.venv/bin/python && echo ".venv/bin/python" || echo python; })

.PHONY: py-install
py-install: ## Install Python deps (uv; falls back to pip)
	cd $(PY) && (uv sync --frozen 2>/dev/null || pip install -e ".[dev]")

.PHONY: py-lint
py-lint: ## Ruff
	cd $(PY) && (uv run ruff check . 2>/dev/null || ruff check .)

.PHONY: py-typecheck
py-typecheck: ## Pyright (strict)
	cd $(PY) && (uv run pyright 2>/dev/null || pyright .)

.PHONY: py-test
py-test: ## Pytest
	cd $(PY) && (uv run pytest -q 2>/dev/null || python -m pytest -q)

# ── Policies / graph / contracts ─────────────────────────────────────────────
.PHONY: policy-check
policy-check: ## Validate policies/*.yaml against policies/schemas/
	pnpm --filter @platform/config run policy:check

.PHONY: cypher-lint
cypher-lint: ## Every .cypher must anchor on $tenant_id (agent.md §12.3)
	bash scripts/cypher-tenant-lint.sh

.PHONY: nginx-test
nginx-test: ## Validate nginx config (needs nginx binary or Docker)
	bash scripts/nginx-test.sh

.PHONY: contract-check
contract-check: ## OpenAPI drift check (regenerate + diff)
	pnpm --filter @platform/contracts run openapi:check

# ── Local dev ────────────────────────────────────────────────────────────────
.PHONY: dev
dev: ## Start gateway + api via wrangler dev (local)
	cd apps/gateway && pnpm dev

.PHONY: dev-web
dev-web: ## Start the web console stub (Vite)
	cd apps/web && pnpm dev

.PHONY: oracle-up
oracle-up: ## Start Oracle stack (neo4j + graph-api + ingest-worker + nginx)
	cd infra/oracle && docker compose up -d --build

.PHONY: oracle-down
oracle-down: ## Stop Oracle stack
	cd infra/oracle && docker compose down

.PHONY: db-up
db-up: ## Start local Postgres (pgvector) for dev
	docker run -d --name platform-pg -p 5432:5432 \
		-e POSTGRES_USER=app -e POSTGRES_PASSWORD=app -e POSTGRES_DB=app \
		pgvector/pgvector:pg17

.PHONY: db-migrate
db-migrate: ## Apply Neon migrations (dbmate)
	dbmate up

.PHONY: rebuild-graph
rebuild-graph: ## Rebuild Neo4j projection from R2 extraction.jsonl (no LLM calls)
	@test -n "$(TENANT)" || { echo "usage: make rebuild-graph TENANT=<uuid> [DOCUMENT=<uuid>] [-- DRY_RUN=1]"; exit 2; }
	cd $(PY) && $(PY_RUN) -m ingest_graph.entrypoints.rebuild_graph --tenant $(TENANT) $(if $(DOCUMENT),--document $(DOCUMENT),) $(if $(DRY_RUN),--dry-run,)

# ── Offline EC2 preparation (no cloud calls/deployment) ──────────────────────
.PHONY: ec2-package ec2-check
ec2-package: ## Create source-only EC2 handoff archive (no secrets or deployment)
	python3 scripts/ec2_package.py --output out/platform-ec2-source.tgz

ec2-check: ## Disposable Docker image/proxy safety checks (requires Docker)
	bash scripts/ec2-offline-check.sh

.PHONY: diagrams-check
diagrams-check: ## Parse Mermaid diagrams and verify their local links (offline)
	pnpm diagrams:check
