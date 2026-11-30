import unittest

from tools.hikyuu.run_walkforward import validate_walkforward_config


class HikyuuWalkForwardConfigTests(unittest.TestCase):
    def test_defaults_are_bounded_and_train_test_bars_must_be_available(self):
        config = validate_walkforward_config({}, 400)
        self.assertEqual(config["trainLen"], 252)
        self.assertEqual(config["testLen"], 63)
        self.assertEqual(len(config["candidates"]), 3)
        with self.assertRaisesRegex(ValueError, "INSUFFICIENT_BARS"):
            validate_walkforward_config({}, 300)

    def test_rejects_candidate_identity_or_period_errors(self):
        with self.assertRaisesRegex(ValueError, "DUPLICATE_CANDIDATE_ID"):
            validate_walkforward_config({
                "trainLen": 100, "testLen": 20,
                "candidates": [
                    {"id": "A", "fast": 5, "slow": 20},
                    {"id": "A", "fast": 8, "slow": 26},
                ],
            }, 160)
        with self.assertRaisesRegex(ValueError, "INVALID_SLOW_PERIOD"):
            validate_walkforward_config({
                "trainLen": 100, "testLen": 20,
                "candidates": [
                    {"id": "A", "fast": 20, "slow": 10},
                    {"id": "B", "fast": 5, "slow": 20},
                ],
            }, 160)

    def test_rejects_nonfinite_cost_and_boolean_periods(self):
        with self.assertRaisesRegex(ValueError, "INVALID_COMMISSION_RATE"):
            validate_walkforward_config({
                "trainLen": 100, "testLen": 20,
                "commissionRate": float("nan"),
                "candidates": [
                    {"id": "A", "fast": 5, "slow": 20},
                    {"id": "B", "fast": 8, "slow": 26},
                ],
            }, 160)
        with self.assertRaisesRegex(ValueError, "INVALID_TRAIN_LEN"):
            validate_walkforward_config({
                "trainLen": True, "testLen": 20,
                "candidates": [
                    {"id": "A", "fast": 5, "slow": 20},
                    {"id": "B", "fast": 8, "slow": 26},
                ],
            }, 160)

    def test_accepts_explicit_costs_and_candidate_grid(self):
        config = validate_walkforward_config({
            "trainLen": 90,
            "testLen": 15,
            "initialBalance": 75_000,
            "sharesPerEntry": 50,
            "commissionRate": 0.001,
            "minimumCommission": 1.0,
            "slippagePct": 0.002,
            "candidates": [
                {"id": "EMA04_18", "fast": 4, "slow": 18},
                {"id": "EMA08_24", "fast": 8, "slow": 24},
            ],
        }, 120)
        self.assertEqual(config["commissionRate"], 0.001)
        self.assertEqual(config["slippagePct"], 0.002)
        self.assertEqual(config["initialBalance"], 75_000.0)


if __name__ == "__main__":
    unittest.main()
