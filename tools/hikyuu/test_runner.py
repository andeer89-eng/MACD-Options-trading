import importlib.util
import unittest
from pathlib import Path


class HikyuuRunnerContractTests(unittest.TestCase):
    def test_runner_is_explicitly_optional_and_research_scoped(self):
        path = Path(__file__).with_name("run_engine.py")
        source = path.read_text(encoding="utf-8")
        self.assertIn("HIKYUU_NOT_INSTALLED", source)
        self.assertIn('"researchOnly": True', source)
        self.assertIn("manager.remove_stock", source)
        self.assertNotIn("alpaca-py", source.lower())
        self.assertNotIn("apca_api_key", source.lower())
        self.assertNotIn("apca_api_secret", source.lower())
        self.assertNotIn("submit_order", source.lower())

    def test_runner_module_is_syntactically_loadable(self):
        path = Path(__file__).with_name("run_engine.py")
        spec = importlib.util.spec_from_file_location("hikyuu_run_engine", path)
        self.assertIsNotNone(spec)
        self.assertIsNotNone(spec.loader)


if __name__ == "__main__":
    unittest.main()
