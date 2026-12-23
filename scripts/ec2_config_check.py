#!/usr/bin/env python3
"""Validate normalized Compose JSON, without printing resolved credentials."""
import json
from pathlib import Path
import sys


def validate(config: dict) -> None:
    services = config["services"]
    assert set(services) == {"neo4j", "graph-api", "graph-schema", "ingest-worker", "nginx", "cloudflared"}, "unexpected services"
    assert all(not s.get("ports") and not s.get("privileged") for s in services.values()), "published or privileged service"
    assert config["networks"]["data"]["internal"] is True, "graph data network must be internal"
    for service, profile in [("ingest-worker", "ingestion"), ("cloudflared", "edge"), ("graph-schema", "maintenance")]:
        assert services[service]["profiles"] == [profile], "explicit profile missing"
    assert services["graph-api"]["environment"]["ENVIRONMENT"] == "staging", "staging auth must be enabled"
    assert "TUNNEL_TOKEN" not in services["ingest-worker"]["environment"], "worker credential overexposure"
    assert "DATABASE_URL" not in services["graph-api"]["environment"], "graph credential overexposure"
    # Compose versions serialize normalized byte counts as either numbers or
    # decimal strings. Both are safe; human size strings are not normalized JSON.
    memory = [int(s.get("mem_limit", 0)) for s in services.values()]
    assert all(n >= 0 for n in memory), "negative memory limit"
    assert sum(memory) < 7 * 1024**3, "memory leaves no OS headroom"


if __name__ == "__main__":
    validate(json.loads(Path(sys.argv[1]).read_text()))
    print("EC2 normalized config safety PASS (resolved values hidden)")
