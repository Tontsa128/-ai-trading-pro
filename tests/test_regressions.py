import importlib.util
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


class RegressionTests(unittest.TestCase):
    def test_archive_default_lookback_satisfies_warmup_check(self):
        source = (ROOT / "scripts" / "archive_binance_history.py").read_text(encoding="utf-8")
        match = re.search(r'"--lookback-days", type=int, default=(\d+)', source)
        self.assertIsNotNone(match)
        # The CLI rejects values below 220, so the default must not be
        # below that or a bare invocation always fails.
        self.assertGreaterEqual(int(match.group(1)), 220)

    def test_gpt_logic_imports_and_fails_clearly_without_client(self):
        path = ROOT / "gpt" / "gpt" / "gpt" / "gpt" / "gpt_logic.py"
        spec = importlib.util.spec_from_file_location("gpt_logic", path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)  # previously ModuleNotFoundError
        self.assertIn("BTC", module.build_market_prompt({"symbol": "BTC"}))
        with self.assertRaises(RuntimeError):
            module.analyze_market_with_gpt("unused", {"symbol": "BTC"})


if __name__ == "__main__":
    unittest.main()
