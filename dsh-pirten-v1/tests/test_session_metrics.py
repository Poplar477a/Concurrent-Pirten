"""Offline tests using only generated JSONL and temporary files."""

from contextlib import nullcontext, redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import reference_probe as probe
from session_metrics import usage


def token(payload):
    return {"type": "token_usage_record", "payload": payload}


def sample(current, total=0):
    return token({"usage": {"input_tokens": current},
                  "thread_token_usage": {"input_tokens": total}})


def item(kind, **fields):
    return {"type": "response_item", "payload": {"type": kind, **fields}}


def line(row):
    return json.dumps(row, ensure_ascii=False).encode("utf-8") + b"\n"


class SessionMetricsTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.path = Path(scratch.name) / "synthetic.jsonl"

    def scan(self, *rows):
        self.path.write_bytes(b"".join(line(row) for row in rows))
        return usage(self.path)

    def test_probe_compatibility(self):
        for rows in (
            [],
            [sample(0), token({"usage": {"input_tokens": 9}})],
            [sample(160_000), sample(2, 800_000), item("function_call"),
             item("custom_tool_call"), item("function_call_output"),
             item("message", role="user", content="<environment_context>"),
             item("message", role="user", content="synthetic input")],
            [sample(12, 28), token({})],
        ):
            actual = self.scan(*rows)
            reference = probe.usage(self.path)
            self.assertEqual({k: actual[k] for k in reference}, reference)
            self.assertEqual(usage(str(self.path)), actual)

    def test_call_boundaries_and_independent_short_session_flag(self):
        for count, expected in ((0, "unknown"), (1, "observed"), (17, "observed"),
                                (18, "observed"), (59, "observed"), (60, "wrap"),
                                (67, "wrap"), (68, "handoff"), (101, "handoff")):
            with self.subTest(count=count):
                metrics = self.scan(*[sample(7, 900_000)] * count)
                self.assertEqual(metrics["calls"], count)
                self.assertEqual(metrics["budget"], expected)
                self.assertIs(metrics["below18NeedsReview"], count < 18)
                self.assertIs(metrics["testEvidenceNeedsReview"], False)

    def test_peak_boundaries_and_cumulative_is_not_context(self):
        for peak, expected in ((0, "observed"), (159_999, "observed"),
                               (160_000, "wrap"), (179_999, "wrap"),
                               (180_000, "handoff"), (180_001, "handoff")):
            with self.subTest(peak=peak):
                metrics = self.scan(sample(peak, 500_000), sample(0, 600_000))
                self.assertEqual(metrics["lastInput"], 0)
                self.assertEqual(metrics["peakInput"], peak)
                self.assertEqual(metrics["cumulativeInput"], 600_000)
                self.assertEqual(metrics["budget"], expected)

    def test_known_limits_take_precedence_over_missing_data(self):
        for count, peak, expected in ((2, 160_000, "wrap"), (60, 180_000, "handoff"),
                                      (68, 160_000, "handoff")):
            metrics = self.scan(sample(peak), *[token(None)] * (count - 1))
            self.assertIsNone(metrics["lastInput"])
            self.assertEqual(metrics["peakInput"], peak)
            self.assertEqual(metrics["budget"], expected)
        for count, expected in ((59, "unknown"), (60, "wrap"), (68, "handoff")):
            metrics = self.scan(*[token({})] * count)
            self.assertEqual(metrics["calls"], count)
            self.assertIsNone(metrics["peakInput"])
            self.assertEqual(metrics["budget"], expected)
            self.assertEqual(metrics["malformedRecords"], count)

    def test_counts_only_raw_top_level_token_records(self):
        duplicate = sample(42, 42)
        rows = [duplicate, duplicate, token([]), token(None),
                {"type": "token_usage_record"},
                {"type": "event_msg", "payload": {"type": "token_count",
                                                   "usage": {"input_tokens": 200_000}}},
                {"type": "event_msg", "payload": duplicate},
                item("message", role="assistant", content="token_usage_record")]
        metrics = self.scan(*rows)
        self.assertEqual(metrics["calls"], 5)
        self.assertEqual(metrics["peakInput"], 42)
        self.assertIsNone(metrics["lastInput"])
        self.assertIsNone(metrics["cumulativeInput"])
        self.assertEqual(metrics["budget"], "unknown")
        self.assertEqual(metrics["malformedRecords"], 3)

    def test_invalid_statistics_are_never_coerced_or_reused(self):
        for invalid in (None, True, False, -1, 1.0, "180000", [], {}, float("nan"),
                        float("inf")):
            with self.subTest(invalid=invalid):
                metrics = self.scan(sample(8, 10), sample(invalid, invalid))
                self.assertEqual(metrics["calls"], 2)
                self.assertEqual(metrics["peakInput"], 8)
                self.assertIsNone(metrics["lastInput"])
                self.assertIsNone(metrics["cumulativeInput"])
                self.assertEqual(metrics["budget"], "unknown")
                self.assertEqual(metrics["malformedRecords"], 1)
        for invalid in (None, [], {}, 1, "invalid"):
            metrics = self.scan(token({"usage": invalid, "thread_token_usage": invalid}))
            self.assertEqual(metrics["malformedRecords"], 1)
            self.assertIsNone(metrics["peakInput"])
            self.assertEqual(metrics["budget"], "unknown")

    def test_independent_partial_statistics(self):
        only_total = self.scan(token({"thread_token_usage": {"input_tokens": 250_000}}))
        self.assertEqual(only_total["cumulativeInput"], 250_000)
        self.assertIsNone(only_total["peakInput"])
        self.assertEqual(only_total["budget"], "unknown")
        only_current = self.scan(sample(123, -1))
        self.assertIsNone(only_current["cumulativeInput"])
        self.assertEqual(only_current["lastInput"], 123)
        self.assertEqual(only_current["malformedRecords"], 1)
        self.assertEqual(only_current["budget"], "observed")

    def test_malformed_lines_count_once_and_do_not_stop_the_scan(self):
        rows = [None, [], 42, "text", False, {}, {"type": []}, token(False), token(""),
                item(None), item([]), item("message", role="user", content=[{}, None]),
                {"type": "response_item", "payload": 4}]
        broken = [b"\n", b"{invalid}\n", b"\xff\n", b"[" * 2000 + b"]" * 2000 + b"\n"]
        self.path.write_bytes(b"".join([*map(line, rows), *broken, line(sample(3, 10))]))
        metrics = usage(self.path)
        self.assertEqual(metrics["malformedRecords"], len(rows) + len(broken))
        self.assertEqual(metrics["calls"], 3)
        self.assertEqual(metrics["lastInput"], 3)
        self.assertEqual(metrics["userInputs"], 0)

    def test_invalid_utf8_preserves_raw_count_without_repairing_numbers(self):
        damaged_text = line({**sample(9), "note": "marker"}).replace(b"marker", b"\xff")
        damaged_number = line(sample(180000)).replace(b"180000", b"18\xff0000")
        self.path.write_bytes(damaged_text + damaged_number)
        metrics = usage(self.path)
        self.assertEqual(metrics["calls"], 2)
        self.assertEqual(metrics["malformedRecords"], 2)
        self.assertEqual(metrics["peakInput"], 9)
        self.assertIsNone(metrics["lastInput"])
        self.assertEqual(metrics["budget"], "unknown")

    def test_counter_literal_filter_and_universal_line_endings(self):
        plain = line(sample(42)).rstrip()
        escaped = plain.replace(b"_record", br"_recor\u0064")
        raw = [plain, escaped, b"\xff" + escaped, b"\xff" + plain, plain]
        for separator in (b"\n", b"\r\n", b"\r"):
            with self.subTest(separator=separator):
                self.path.write_bytes(separator.join(raw))
                self.assertEqual(usage(self.path)["calls"], 3)

    def test_user_input_and_injected_context_are_counted_separately(self):
        def message(text):
            return item("message", role="user", content=[{"type": "input_text", "text": text}])

        metrics = self.scan(
            message("说明 <environment_context> 的用法"), message("  <environment_context>\n"),
            message("# AGENTS.md instructions for synthetic"), message("<turn_aborted>"),
            item("message", role="user", content="ordinary"),
            item("message", role="user", content=[{"type": "input_image"}]),
            item("message", role="user", content=[]),
            item("message", role="developer", content="instruction"),
            {"type": "event_msg",
             "payload": {"type": "user_message", "message": "ordinary"}},
        )
        self.assertEqual(metrics["userItems"], 7)
        self.assertEqual(metrics["userInputs"], 3)
        self.assertEqual(metrics["injectedUserItems"], 3)
        self.assertEqual(metrics["malformedRecords"], 1)

    def test_only_structured_tool_calls_and_results_count(self):
        metrics = self.scan(
            item("function_call", name="other", arguments={"cmd": "pytest"}),
            item("custom_tool_call", name="apply_patch", input="pytest"),
            item("function_call_output", output="pytest passed"),
            item("custom_tool_call_output", output="python3 -m unittest"),
            item("function_call_output", output="test summary"),
            item("message", role="user", content="function_call pytest"),
            item("message", role="assistant", content="custom_tool_call_output"),
            {"type": "event_msg", "payload": {"type": "function_call"}},
        )
        self.assertEqual(metrics["tools"], 2)
        self.assertEqual(metrics["toolResults"], 3)
        self.assertIs(metrics["testEvidenceNeedsReview"], False)

    def test_runner_invocations_are_review_hints_even_with_success_output(self):
        for call in (
            item("function_call", name="exec_command",
                 arguments=json.dumps({"cmd": "python3 -m unittest discover -s tests -v"})),
            item("function_call", name="shell", arguments={"command": ["bash", "-lc", "pytest"]}),
            item("function_call", name="shell", arguments={"command": ["python", "-m", "pytest"]}),
            item("custom_tool_call", name="shell_command", input="cd tests && go test ./..."),
            item("function_call", name="exec_command",
                 arguments={"cmd": "pwd\nPYTHONDONTWRITEBYTECODE=1 python3.11 -B -m unittest"}),
            item("function_call", name="exec_command", arguments={"cmd": "cd tests&&pytest"}),
            item("function_call", name="exec_command", arguments={"cmd": "npm run test"}),
        ):
            self.assertIs(self.scan(call)["testEvidenceNeedsReview"], True)
            metrics = self.scan(call, item("function_call_output", output="passed"))
            self.assertIs(metrics["testEvidenceNeedsReview"], True)
            self.assertEqual(metrics["budget"], "unknown")
        for args in ("{", [], None, {"cmd": 1}, {"cmd": ["echo", {}]},
                     {"cmd": "echo 'run && pytest'"}, {"cmd": "pytest '"}, {"cmd": "go run test"},
                     {"cmd": "python-helper -m unittest"}, {"cmd": ["echo", "&&", "pytest"]}):
            metrics = self.scan(item("function_call", name="exec_command", arguments=args))
            self.assertEqual(metrics["tools"], 1)
            self.assertIs(metrics["testEvidenceNeedsReview"], False)

    def test_no_body_path_or_identifiers_are_emitted(self):
        marker = "synthetic-private-marker"
        self.path = self.path.with_name(marker + ".jsonl")
        captured = io.StringIO()
        with redirect_stdout(captured), redirect_stderr(captured):
            metrics = self.scan(
                {**sample(1), "id": marker, "timestamp": marker},
                item("message", role="user", content=marker),
                item("function_call", name="exec_command", call_id=marker,
                     arguments=json.dumps({"cmd": "pytest " + marker})),
                item("function_call_output", call_id=marker, output=marker),
                sample(marker, marker),
            )
        self.assertEqual(captured.getvalue(), "")
        self.assertNotIn(marker, json.dumps(metrics))
        for key, value in metrics.items():
            if key != "budget":
                self.assertIn(type(value), (type(None), bool, int))

    def test_append_completes_truncated_last_line_without_double_counting(self):
        tail = line(sample(160_000, 300_000)).rstrip(b"\n")
        self.path.write_bytes(line(sample(10)) + tail[:-3])
        before = usage(self.path)
        self.assertEqual((before["calls"], before["malformedRecords"]), (1, 1))
        self.assertEqual(before["peakInput"], 10)
        with self.path.open("ab") as writer:
            writer.write(tail[-3:])
        after = usage(self.path)
        self.assertEqual((after["calls"], after["malformedRecords"]), (2, 0))
        self.assertEqual(after["budget"], "wrap")
        self.assertEqual(usage(self.path), after)

    def test_iteration_only_stream_can_grow_during_scan(self):
        self.path.write_bytes(line(sample(1)))
        with self.path.open(encoding="utf-8") as source, self.path.open("ab") as writer:
            def growing():
                yield next(source)
                writer.write(line(sample(180_000)))
                writer.flush()
                yield from source

            with patch.object(Path, "open", return_value=nullcontext(growing())):
                metrics = usage(self.path)
        self.assertEqual(metrics["calls"], 2)
        self.assertEqual(metrics["budget"], "handoff")

    def test_missing_file_and_interrupted_read_do_not_claim_normal_usage(self):
        missing = usage(self.path)
        self.assertIs(missing["readError"], True)
        self.assertEqual(missing["budget"], "unknown")
        self.assertEqual(missing["malformedRecords"], 0)

        def interrupted():
            yield line(sample(10)).decode("utf-8")
            raise OSError("synthetic interruption")

        with patch.object(Path, "open", return_value=nullcontext(interrupted())):
            metrics = usage(self.path)
        self.assertIs(metrics["readError"], True)
        self.assertEqual(metrics["lastInput"], 10)
        self.assertEqual(metrics["budget"], "unknown")


if __name__ == "__main__":
    unittest.main()

