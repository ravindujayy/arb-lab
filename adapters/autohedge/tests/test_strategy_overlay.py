import importlib.util
import types
import unittest
from pathlib import Path


MODULE_PATH = Path(__file__).parents[1] / "strategy_overlay.py"
SPEC = importlib.util.spec_from_file_location("strategy_overlay", MODULE_PATH)
overlay = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(overlay)


class StrategyOverlayTests(unittest.TestCase):
    def test_only_four_research_prompts_are_replaced(self):
        original_execution = "ORIGINAL EXECUTION PROMPT MUST REMAIN"
        prompts = types.SimpleNamespace(
            DIRECTOR_PROMPT="old director",
            QUANT_PROMPT="old quant",
            RISK_PROMPT="old risk",
            SENTIMENT_PROMPT="old sentiment",
            EXECUTION_PROMPT=original_execution,
        )

        overlay.apply_strategy_overlay(prompts)

        self.assertEqual(prompts.DIRECTOR_PROMPT, overlay.DIRECTOR_PROMPT)
        self.assertEqual(prompts.QUANT_PROMPT, overlay.QUANT_PROMPT)
        self.assertEqual(prompts.RISK_PROMPT, overlay.RISK_PROMPT)
        self.assertEqual(prompts.SENTIMENT_PROMPT, overlay.SENTIMENT_PROMPT)
        self.assertEqual(prompts.EXECUTION_PROMPT, original_execution)

    def test_overlay_does_not_define_or_replace_execution_wiring(self):
        self.assertFalse(hasattr(overlay, "EXECUTION_PROMPT"))
        self.assertFalse(hasattr(overlay, "execution_agent"))
        self.assertFalse(hasattr(overlay, "ALL_AGENTS"))
        self.assertFalse(hasattr(overlay, "director_agent"))


if __name__ == "__main__":
    unittest.main()
