# -*- coding: utf-8 -*-
"""Optional GPT market commentary.

This module previously imported ``.gpt_client`` and ``.gpt_prompts``,
neither of which exists at this package level, so importing it always
failed with ModuleNotFoundError. Nothing in the app uses it. It now
imports cleanly and fails with a clear error if called without a
configured client, instead of pretending to work.
"""

import json


def build_market_prompt(market_data: dict) -> str:
    return (
        "Analysoi seuraava markkinadata lyhyesti suomeksi. "
        "Älä anna sijoitusneuvoja äläkä lupaa tuottoja.\n"
        + json.dumps(market_data, ensure_ascii=False, sort_keys=True)
    )


def analyze_market_with_gpt(api_key: str, market_data: dict) -> str:
    raise RuntimeError(
        "GPT client is not configured in this repository; "
        "analyze_market_with_gpt is unavailable."
    )
