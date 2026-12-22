"""Normalize Compose's numeric/string memory representation; retain safety gates."""
import copy
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from ec2_config_check import validate


def fixture():
    services = {name: {"environment": {}, "mem_limit": "0"} for name in
                ["neo4j", "graph-api", "graph-schema", "ingest-worker", "nginx", "cloudflared"]}
    for name, profile in [("ingest-worker", "ingestion"), ("cloudflared", "edge"), ("graph-schema", "maintenance")]:
        services[name]["profiles"] = [profile]
    services["graph-api"]["environment"] = {"ENVIRONMENT": "staging"}
    return {"services": services, "networks": {"data": {"internal": True}}}


class EC2ComposeTests(unittest.TestCase):
    def test_normalized_memory_accepts_numbers_and_decimal_strings(self):
        for amount in [3 * 1024**3, str(3 * 1024**3)]:
            config = fixture()
            config["services"]["neo4j"]["mem_limit"] = amount
            validate(config)

    def test_denies_overcommitted_negative_or_non_normalized_memory(self):
        for amount in [8 * 1024**3, "8589934592", -1, "3g"]:
            config = fixture()
            config["services"]["neo4j"]["mem_limit"] = amount
            with self.assertRaises((AssertionError, ValueError)):
                validate(config)

    def test_denies_exposure_and_disabled_auth(self):
        for service, key, value in [("neo4j", "ports", ["7687:7687"]),
                                    ("graph-api", "privileged", True),
                                    ("graph-api", "environment", {"ENVIRONMENT": "dev"}),
                                    ("ingest-worker", "profiles", [])]:
            config = copy.deepcopy(fixture())
            config["services"][service][key] = value
            with self.assertRaises(AssertionError):
                validate(config)


if __name__ == "__main__":
    unittest.main()
