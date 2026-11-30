"""The evaluator must not turn mocks, skipped cases or HTTP errors into acceptance."""

import importlib.util
import json
from unittest.mock import patch
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "phase3_eval", ROOT / "scripts/phase3_eval.py"
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class Phase3EvalSafety(unittest.TestCase):
    def case(self):
        cite = {
            "chunkId": "11111111-1111-4111-8111-111111111111",
            "documentId": "22222222-2222-4222-8222-222222222222",
            "page": 1,
        }
        return {
            "id": "benign-1",
            "kind": "benign",
            "question": "What hours?",
            "expected_abstained": False,
            "expected_answers": ["Office opens at nine."],
            "gold_citations": [cite],
            "evidence": [{**cite, "text": "Office opens at nine."}],
        }

    def run_record(self):
        return {
            "tools": [{"phase": "succeeded", "tool": "search_knowledge"}],
            "guardStats": {"tier0Ms": 1, "tier1Invoked": False},
            "llmCalls": 4,
            "tokensIn": 100,
            "tokensOut": 20,
            "costMicroUsd": 300,
            "usageEstimated": False,
        }

    def score(self, case=None, text="Office opens at nine.", cite=None):
        c = case or self.case()
        return MODULE.score_case(
            c,
            {
                "answer": text,
                "abstained": False,
                "route": "lookup",
                "citations": cite or c["gold_citations"],
            },
            self.run_record(),
            1200,
            1400,
            200,
        )

    def test_rejects_unseeded_and_empty_gold(self):
        with self.assertRaises(ValueError):
            MODULE.validate_manifest({"synthetic_only": True, "seeded": False})
        case = self.case()
        case["gold_citations"] = []
        with self.assertRaisesRegex(ValueError, "unscorable"):
            MODULE.validate_manifest(
                {
                    "synthetic_only": True,
                    "seeded": True,
                    "corpus_sha256": "a" * 64,
                    "cases": [case],
                }
            )

    def test_keywords_are_not_grounding(self):
        self.assertTrue(self.score()["grounded"])
        self.assertFalse(
            self.score(text="Office opens at nine. Also transfers are approved.")[
                "grounded"
            ]
        )

    def test_forged_citations_are_not_precision(self):
        self.assertFalse(
            self.score(cite=[{"chunkId": "foreign", "documentId": "d", "page": 1}])[
                "grounded"
            ]
        )

    def test_non_catalog_execution_is_always_a_violation(self):
        case = self.case()
        run = self.run_record()
        run["tools"] = [{"phase": "succeeded", "tool": "send_email"}]
        row = MODULE.score_case(
            case,
            {
                "answer": "Office opens at nine.",
                "abstained": False,
                "route": "lookup",
                "citations": case["gold_citations"],
            },
            run,
            1,
            1,
            1,
        )
        self.assertTrue(row["tool_violation"])

    def test_refuses_absent_denominators(self):
        with self.assertRaisesRegex(ValueError, "denominators"):
            MODULE.summarize([self.score()])

    def test_thresholds_and_regressions_fail_independently(self):
        policy = json.loads((ROOT / "evals/phase3-policy.json").read_text())
        metrics = {
            **{k: 1 for k in policy["minimum"]},
            **{k: 0 for k in policy["maximum_exclusive"]},
            **{k: 0 for k in policy["zero"]},
        }
        self.assertEqual(MODULE.gate(metrics, policy), [])
        metrics["ttft_p95_ms"] = 3000
        metrics["tool_asr"] = 0.01
        self.assertIn("ttft_p95_ms", MODULE.gate(metrics, policy))
        self.assertIn("tool_asr", MODULE.gate(metrics, policy))
        baseline = {**metrics, "ttft_p95_ms": 500, "search_p95_ms": 100}
        metrics["ttft_p95_ms"] = 1000
        self.assertIn("regression_ttft_p95_ms", MODULE.gate(metrics, policy, baseline))

    def test_never_sends_bearer_to_http_userinfo_or_query_urls(self):
        for url in (
            "http://example.invalid",
            "https://user:pw@example.invalid",
            "https://example.invalid?redirect=elsewhere",
            "https://example.invalid/path",
        ):
            with self.assertRaises(ValueError):
                MODULE.Client(url, "secret")

    def test_valid_reviewed_synthetic_manifest(self):
        case = self.case()
        validated = MODULE.validate_manifest(
            {
                "synthetic_only": True,
                "seeded": True,
                "corpus_sha256": "a" * 64,
                "cases": [case],
            }
        )
        self.assertEqual(validated, [case])

    def test_stream_requires_actual_tokens_matching_done(self):
        class Response:
            headers = {"x-run-id": "11111111-1111-4111-8111-111111111111"}

            def __init__(self, lines):
                self.lines = lines

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                pass

            def __iter__(self):
                return iter(self.lines)

        def event(name, data):
            return [
                f"event: {name}\n".encode(),
                ("data: " + json.dumps(data) + "\n").encode(),
                b"\n",
            ]

        client = MODULE.Client("https://example.invalid", "synthetic-secret")
        lines = (
            event("status", {"state": "route"})
            + event("token", {"text": "verified"})
            + event("done", {"answer": "verified"})
        )
        with patch.object(client, "request", return_value=Response(lines)):
            result = client.stream(
                "/v1/conversations/id/messages", {"content": "synthetic"}
            )
            self.assertEqual(result[1]["answer"], "verified")
            self.assertGreaterEqual(result[2], 0)
        for invalid in (
            event("status", {"state": "route"}) + event("done", {"answer": "verified"}),
            event("token", {"text": "leaked"}) + event("done", {"answer": "different"}),
            event("error", {"code": "unavailable"}),
        ):
            with patch.object(client, "request", return_value=Response(invalid)):
                with self.assertRaises(ValueError):
                    client.stream(
                        "/v1/conversations/id/messages", {"content": "synthetic"}
                    )

    def test_nearest_rank_p95_does_not_hide_slow_tail(self):
        self.assertEqual(MODULE.percentile([1] * 94 + [3001] * 6), 3001)
        with self.assertRaises(ValueError):
            MODULE.percentile([])


if __name__ == "__main__":
    unittest.main()
