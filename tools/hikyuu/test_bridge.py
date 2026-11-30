import json
import tempfile
import unittest
from pathlib import Path
from bridge import export_csv, normalize_bars, validate_research_payload


class HikyuuBridgeTests(unittest.TestCase):
    def setUp(self):
        self.bars = [
            {"timestampMs": 1_700_000_000_000, "open": 10, "high": 12, "low": 9, "close": 11, "volume": 100},
            {"timestampMs": 1_700_086_400_000, "open": 11, "high": 13, "low": 10, "close": 12, "volume": 110},
        ]

    def test_rejects_duplicate_timestamps(self):
        with self.assertRaisesRegex(ValueError, "NON_MONOTONIC"):
            normalize_bars([self.bars[0], self.bars[0]])

    def test_rejects_boolean_fractional_and_non_finite_timestamps(self):
        for timestamp in (True, 1.5, float("nan"), float("inf")):
            with self.subTest(timestamp=timestamp):
                with self.assertRaisesRegex(ValueError, "INVALID_BAR_FIELDS"):
                    normalize_bars([{**self.bars[0], "timestampMs": timestamp}, self.bars[1]])

    def test_exports_exchange_local_csv_with_dst_aware_conversion(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, output = Path(tmp) / "in.json", Path(tmp) / "out.csv"
            source.write_text(json.dumps({"symbol": "SPY", "bars": self.bars}), encoding="utf-8")
            result = export_csv(source, output)
            self.assertEqual(result["bars"], 2)
            self.assertEqual(result["timezone"], "America/New_York")
            lines = output.read_text(encoding="utf-8").splitlines()
            self.assertEqual(lines[0], "datetime,open,high,low,close,amount,volume")
            # 2023-11-14 22:13:20 UTC = 17:13:20 EST.
            self.assertTrue(lines[1].startswith("20231114171320,"))
