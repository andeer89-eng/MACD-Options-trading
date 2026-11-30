"""Native integration test for Hikyuu SYS_WalkForward on synthetic US bars."""
from __future__ import annotations

import faulthandler
import json
import math
import unittest
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from tools.hikyuu.run_walkforward import run_hikyuu_walkforward


MARKET_TZ = ZoneInfo("America/New_York")


def build_walkforward_payload():
    bars = []
    first = datetime(2026, 1, 2, tzinfo=MARKET_TZ)
    day = first
    index = 0
    while index < 180:
        if day.weekday() < 5:
            close = (
                100.0
                + 0.025 * index
                + 2.4 * math.sin(index / 5.0)
                + 1.1 * math.sin(index / 13.0)
            )
            open_price = close - 0.12 * math.sin(index / 2.0)
            wick = 0.45 + (index % 9) * 0.07 + abs(math.sin(index / 4.0)) * 0.25
            bars.append({
                "timestampMs": int(day.timestamp() * 1000),
                "open": open_price,
                "high": max(open_price, close) + wick,
                "low": min(open_price, close) - wick,
                "close": close,
                "volume": 100_000 + (index % 23) * 1_000,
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
        "end": "2026-10-01T00:00:00Z",
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "bars": bars,
        "walkForward": {
            "trainLen": 100,
            "testLen": 20,
            "initialBalance": 100_000,
            "sharesPerEntry": 100,
            "commissionRate": 0.0005,
            "minimumCommission": 0,
            "slippagePct": 0.0005,
            "candidates": [
                {"id": "EMA04_18", "fast": 4, "slow": 18},
                {"id": "EMA08_26", "fast": 8, "slow": 26},
                {"id": "EMA12_40", "fast": 12, "slow": 40},
            ],
        },
    }


class HikyuuNativeWalkForwardTests(unittest.TestCase):
    def test_sys_walkforward_selects_on_train_and_reports_rolling_oos(self):
        faulthandler.enable()
        payload = build_walkforward_payload()
        print("HIKYUU_WF_TEST:starting", flush=True)
        result = run_hikyuu_walkforward(payload)
        print("HIKYUU_WF_TEST:runner_returned", flush=True)

        self.assertEqual(result["engine"], "hikyuu")
        self.assertEqual(result["engineVersion"], "3.0.2")
        self.assertEqual(result["method"], "SYS_WalkForward")
        self.assertEqual(result["selection"]["selector"], "SE_PerformanceOptimal")
        self.assertEqual(
            result["selection"]["rankingMetric"],
            "Account Avg Annual Return %",
        )
        self.assertEqual(result["selection"]["selectorMarket"], "US")
        self.assertEqual(result["selection"]["selectorCalendarIndex"], "USSPY")
        self.assertEqual(result["controls"]["selectorMarket"], "US")
        self.assertEqual(result["controls"]["walkForwardMarket"], "US")
        self.assertEqual(result["controls"]["selectorCalendarIndex"], "USSPY")
        self.assertEqual(result["symbol"], "SPY")
        self.assertTrue(result["researchOnly"])
        self.assertEqual(result["controls"]["trainLenBars"], 100)
        self.assertEqual(result["controls"]["testLenBars"], 20)
        self.assertFalse(result["controls"]["outOfSampleUsedForSelection"])
        self.assertEqual(result["controls"]["nativeTradeCostModel"], "TC_Zero")
        self.assertEqual(result["controls"]["commissionAccounting"], "POST_TRADE_NAV_ADJUSTMENT")
        self.assertFalse(result["controls"]["commissionAffectsOrderFeasibility"])
        self.assertEqual(result["outOfSample"]["barCount"], 80)
        self.assertEqual(len(result["outOfSample"]["equityCurve"]), 80)
        self.assertGreaterEqual(len(result["selection"]["windows"]), 4)
        self.assertEqual(
            sum(window["outOfSampleBars"] for window in result["selection"]["windows"]),
            result["outOfSample"]["barCount"],
        )
        self.assertEqual(len(result["datasetDigest"]), 64)
        self.assertGreaterEqual(result["outOfSample"]["metrics"]["observations"], 79)
        self.assertEqual(
            result["outOfSample"]["grossMetrics"]["observations"],
            result["outOfSample"]["metrics"]["observations"],
        )
        self.assertTrue(all(
            trade["commissionEstimate"] >= 0 and trade["hikyuuCost"] == 0
            for trade in result["outOfSample"]["trades"]
        ))
        self.assertTrue(all(
            item["selectedCandidateId"] in {"EMA04_18", "EMA08_26", "EMA12_40", None}
            for item in result["selection"]["windows"]
        ))
        json.dumps(result, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
