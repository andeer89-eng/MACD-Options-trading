import os
import tempfile
import unittest
from unittest.mock import patch

import trullas_scanner_247 as scanner


def sample_setup():
    return {
        "symbol": "AAPL",
        "timeframe": "1d",
        "type": "BULLISH_TRIPLE_DIVERGENCE",
        "score": 90,
        "currentPrice": 200.0,
        "triggerPrice": 195.0,
        "stopLoss": 190.0,
        "tp1_382": 202.0,
        "tp2_618": 210.0,
        "riskRewardRatio": 2.0,
        "p1": {"price": 180.0},
        "p2": {"price": 175.0},
        "p3": {"price": 170.0, "date": "2026-11-27"},
        "confirmationDate": "2026-11-30",
    }


class ScannerSignalDeduplicationTests(unittest.TestCase):
    def test_signal_key_uses_symbol_timeframe_type_and_p3_timestamp(self):
        base = sample_setup()
        key = scanner.build_signal_dedupe_key(base)
        self.assertEqual(key, "AAPL|1d|BULLISH_TRIPLE_DIVERGENCE|2026-11-27")

        changed_pivot = dict(base, p3={"price": 170.0, "date": "2026-11-28"})
        changed_symbol = dict(base, symbol="MSFT")
        self.assertNotEqual(key, scanner.build_signal_dedupe_key(changed_pivot))
        self.assertNotEqual(key, scanner.build_signal_dedupe_key(changed_symbol))

    def test_delivery_keys_persist_across_process_cycles(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "state", "seen.json")
            original = {"AAPL|1d|BULLISH_TRIPLE_DIVERGENCE|2026-11-27|telegram"}
            scanner.save_seen_signal_keys(original, path)
            self.assertEqual(scanner.load_seen_signal_keys(path), original)

    def test_corrupt_state_fails_closed_instead_of_resetting_dedupe(self):
        with tempfile.TemporaryDirectory() as directory:
            path = os.path.join(directory, "seen.json")
            with open(path, "w", encoding="utf-8") as handle:
                handle.write("{not valid json")
            with self.assertRaises(RuntimeError):
                scanner.load_seen_signal_keys(path)

    def test_scan_cycle_deduplicates_channels_independently(self):
        with tempfile.TemporaryDirectory() as directory:
            state_path = os.path.join(directory, "seen.json")
            setup = sample_setup()
            with patch.object(scanner, "fetch_yahoo_candles", return_value=[{"close": 200.0}]), \
                 patch.object(scanner, "detect_trullas_divergences", return_value=[setup]), \
                 patch.object(scanner, "fetch_sec_filings", return_value=[]), \
                 patch.object(scanner, "send_telegram_alert", side_effect=[False, True]) as telegram, \
                 patch.object(scanner, "send_discord_webhook", return_value=True) as discord, \
                 patch.object(scanner, "log"):
                first = scanner.run_scan_cycle(
                    ["AAPL"], "1d", "token", "chat", "https://discord.invalid/hook",
                    seen_signals_path=state_path,
                )
                second = scanner.run_scan_cycle(
                    ["AAPL"], "1d", "token", "chat", "https://discord.invalid/hook",
                    seen_signals_path=state_path,
                )

            self.assertEqual(first, 1)
            self.assertEqual(second, 1)
            self.assertEqual(telegram.call_count, 2, "failed Telegram delivery should retry")
            self.assertEqual(discord.call_count, 1, "successful Discord delivery should not duplicate")


if __name__ == "__main__":
    unittest.main()
