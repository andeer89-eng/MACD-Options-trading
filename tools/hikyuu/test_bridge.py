import json
import tempfile
import unittest
from pathlib import Path
from bridge import export_csv, normalize_bars, validate_research_payload, research_dataset_digest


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

    def test_requires_complete_adjusted_paper_daily_data_and_provenance(self):
        from datetime import datetime
        from zoneinfo import ZoneInfo
        market_tz = ZoneInfo("America/New_York")
        dates = [datetime(2026, 1, 2, tzinfo=market_tz), datetime(2026, 1, 5, tzinfo=market_tz)]
        bars = [
            {"timestampMs": int(dt.timestamp() * 1000), "open": 10, "high": 12,
             "low": 9, "close": 11, "volume": 100}
            for dt in dates
        ]
        payload = {
            "mode": "PAPER", "researchOnly": True, "complete": True,
            "symbol": "SPY", "timeframe": "1Day", "feed": "iex",
            "adjustment": "all", "timezone": "UTC",
            "start": "2026-01-01T00:00:00Z", "end": "2026-01-06T00:00:00Z",
            "fetchedAt": "2026-01-06T12:00:00Z", "bars": bars,
        }
        self.assertEqual(len(validate_research_payload(payload)), 2)
        with self.assertRaisesRegex(ValueError, "INCOMPLETE_DATASET"):
            validate_research_payload({**payload, "complete": False})
        with self.assertRaisesRegex(ValueError, "UNSUPPORTED_DATA_PROVENANCE"):
            validate_research_payload({**payload, "feed": "sip"})
        with self.assertRaisesRegex(ValueError, "NON_DAILY_MARKET_TIMESTAMP"):
            validate_research_payload({**payload, "bars": self.bars})

    def test_dataset_digest_covers_bars_and_provenance(self):
        bars = normalize_bars(self.bars)
        source = {
            "provider": "alpaca", "mode": "PAPER", "timeframe": "1Day",
            "feed": "iex", "adjustment": "all", "timezone": "UTC",
            "start": "2023-11-01T00:00:00Z", "end": "2023-11-20T00:00:00Z",
            "fetchedAt": "2023-11-21T12:00:00Z", "complete": True,
            "amountSemantics": "zero_placeholder_not_supplied_by_daily_bars_adapter",
        }
        first = research_dataset_digest("SPY", source, bars)
        self.assertEqual(first, research_dataset_digest("SPY", source, bars))
        self.assertEqual(len(first), 64)
        self.assertNotEqual(first, research_dataset_digest("SPY", {**source, "feed": "sip"}, bars))
        changed = list(bars)
        changed[-1] = (changed[-1][0], *changed[-1][1:5], changed[-1][5] + 1)
        self.assertNotEqual(first, research_dataset_digest("SPY", source, changed))

    def test_digest_matches_cross_language_golden_vector(self):
        bars = normalize_bars([
            {"timestampMs": 1767330000000, "open": 10.1, "high": 11.3,
             "low": 9.5, "close": 10.7, "volume": 100},
            {"timestampMs": 1767589200000, "open": 10.7, "high": 12.0,
             "low": 10.1, "close": 11.8, "volume": 150},
        ])
        source = {
            "provider": "alpaca", "mode": "PAPER", "timeframe": "1Day",
            "feed": "iex", "adjustment": "all", "timezone": "UTC",
            "start": "2026-01-01T00:00:00Z", "end": "2026-01-06T00:00:00Z",
            "fetchedAt": "2026-01-06T12:00:00Z", "complete": True,
            "amountSemantics": "zero_placeholder_not_supplied_by_daily_bars_adapter",
        }
        self.assertEqual(
            research_dataset_digest("SPY", source, bars),
            "3652114d2104380bbbc063a4bcef7aaf64fc72fe4a468cdfc2092fb90abcec39",
        )
