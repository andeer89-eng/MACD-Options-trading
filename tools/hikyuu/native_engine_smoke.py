"""Native smoke test for the optional Hikyuu external-Stock data path."""
from __future__ import annotations

import unittest
import json
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from tools.hikyuu.run_engine import run_hikyuu


MARKET_TZ = ZoneInfo("America/New_York")


def build_payload():
    bars = []
    first_day = datetime(2026, 1, 2, tzinfo=MARKET_TZ)
    index = 0
    day = first_day
    while index < 160:
        if day.weekday() < 5:
            close = 100.0 + index * 0.15 + ((index % 7) - 3) * 0.08
            open_price = close - 0.12
            true_range_wick = 0.65 + (index % 11) * 0.055 + abs(__import__("math").sin(index / 4)) * 0.23
            bars.append({
                "timestampMs": int(day.timestamp() * 1000),
                "open": open_price,
                "high": close + true_range_wick,
                "low": open_price - true_range_wick,
                "close": close,
                "volume": 100_000 + index * 1_000,
            })
            index += 1
        day += timedelta(days=1)
    return {
        "mode": "PAPER",
        "researchOnly": True,
        "complete": True,
        "symbol": "SPY",
        "timeframe": "1Day",
        "feed": "iex",
        "adjustment": "all",
        "timezone": "UTC",
        "start": "2026-01-01T00:00:00Z",
        "end": "2026-04-30T00:00:00Z",
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "bars": bars,
    }


class HikyuuNativeEngineTests(unittest.TestCase):
    def test_external_stock_import_and_daily_indicators_execute(self):
        result = run_hikyuu(build_payload())

        self.assertEqual(result["engine"], "hikyuu")
        self.assertEqual(result["engineVersion"], "3.0.0")
        self.assertEqual(result["symbol"], "SPY")
        self.assertEqual(result["timeframe"], "1d")
        self.assertEqual(result["bars"], 160)
        self.assertTrue(result["researchOnly"])
        self.assertTrue(result["source"]["complete"])
        self.assertEqual(result["source"]["feed"], "iex")
        self.assertEqual(len(result["datasetDigest"]), 64)
        self.assertGreater(len(result["indicatorRows"]), 0)
        self.assertIsNotNone(result["last"])
        self.assertIn("ema12_value0", result["last"])
        self.assertIn("ema26_value0", result["last"])
        self.assertIn("rsi14_value0", result["last"])
        self.assertIn("atr_sma14_value0", result["last"])
        self.assertTrue(any(key.startswith("macd_value") for key in result["last"]))
        json.dumps(result, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
