import unittest
import json
import subprocess
from pathlib import Path

import numpy as np
import pandas as pd

from radar_indicators import add_indicators, calculate_spot_position, detect_triangle, evaluate_signal_gates, rsi, signal_context_is_valid, validate_ohlcv


def sample_ohlcv(rows=80):
    index = pd.date_range("2026-01-01", periods=rows, freq="h", tz="UTC")
    close = pd.Series([100 + i * 0.17 + np.sin(i / 3) for i in range(rows)], index=index)
    return pd.DataFrame({
        "Open": close - 0.2, "High": close + 0.8, "Low": close - 0.9,
        "Close": close, "Volume": [10 + (i % 7) for i in range(rows)],
    }, index=index)


class CausalIndicatorTests(unittest.TestCase):
    def test_wilder_warmups_match_javascript_seed_indices(self):
        result = add_indicators(sample_ohlcv())
        self.assertTrue(result["RSI"].iloc[:14].isna().all())
        self.assertTrue(np.isfinite(result["RSI"].iloc[14]))
        self.assertTrue(result["ATR"].iloc[:14].isna().all())
        self.assertTrue(np.isfinite(result["ATR"].iloc[14]))
        self.assertTrue(result["PDI"].iloc[:14].isna().all())
        self.assertTrue(np.isfinite(result["PDI"].iloc[14]))
        self.assertTrue(result["ADX"].iloc[:27].isna().all())
        self.assertTrue(np.isfinite(result["ADX"].iloc[27]))
        self.assertTrue(result["VOL_MA"].iloc[:20].isna().all())
        self.assertTrue(np.isfinite(result["VOL_MA"].iloc[20]))

    def test_prefix_results_do_not_depend_on_future_rows(self):
        source = sample_ohlcv()
        full = add_indicators(source)
        columns = ["EMA9", "EMA21", "EMA50", "EMA100", "EMA200", "RSI", "MACD",
                   "MACD_SIGNAL", "MACD_HIST", "ATR", "ATR_PCT", "PDI", "MDI",
                   "ADX", "VOL_MA", "VOLUME_RATIO", "VWAP"]
        for end in (20, 35, 55, 79):
            prefix = add_indicators(source.iloc[: end + 1])
            pd.testing.assert_frame_equal(
                full.loc[prefix.index, columns], prefix[columns],
                check_exact=False, rtol=1e-12, atol=1e-12,
            )

    def test_vwap_never_backfills_from_first_positive_volume(self):
        source = sample_ohlcv(30)
        source.loc[source.index[:3], "Volume"] = 0
        result = add_indicators(source)
        self.assertTrue(result["VWAP"].iloc[:3].isna().all())
        self.assertTrue(np.isfinite(result["VWAP"].iloc[3]))
        self.assertTrue(result["VWAP"].iloc[3:].notna().all())

    def test_vwap_resets_at_utc_day_boundary(self):
        source = sample_ohlcv(30)
        result = add_indicators(source)
        second_day_start = result.index.get_loc(pd.Timestamp("2026-01-02 00:00:00", tz="UTC"))
        expected = (source["High"].iloc[second_day_start] + source["Low"].iloc[second_day_start] +
                    source["Close"].iloc[second_day_start]) / 3
        self.assertAlmostEqual(result["VWAP"].iloc[second_day_start], expected, places=12)

    def test_volume_average_excludes_the_current_candle(self):
        source = sample_ohlcv(30)
        source["Volume"] = 10.0
        source.iloc[-1, source.columns.get_loc("Volume")] = 100.0
        result = add_indicators(source)
        self.assertEqual(result["VOL_MA"].iloc[-1], 10.0)
        self.assertEqual(result["VOLUME_RATIO"].iloc[-1], 10.0)

    def test_all_zero_volume_keeps_vwap_and_volume_ratio_unavailable(self):
        source = sample_ohlcv(30)
        source["Volume"] = 0
        result = add_indicators(source)
        self.assertTrue(result["VWAP"].isna().all())
        self.assertTrue(result["VOLUME_RATIO"].isna().all())

    def test_rsi_flat_market_is_fifty_after_wilder_warmup(self):
        result = rsi(pd.Series([100.0] * 30))
        self.assertTrue(result.iloc[:14].isna().all())
        self.assertTrue(result.iloc[14:].eq(50.0).all())

    def test_rsi_uninterrupted_rise_is_one_hundred_after_warmup(self):
        result = rsi(pd.Series(np.arange(1.0, 31.0)))
        self.assertTrue(result.iloc[:14].isna().all())
        self.assertTrue(result.iloc[14:].eq(100.0).all())

    def test_rsi_uninterrupted_fall_is_zero_after_warmup(self):
        result = rsi(pd.Series(np.arange(30.0, 0.0, -1.0)))
        self.assertTrue(result.iloc[:14].isna().all())
        self.assertTrue(result.iloc[14:].eq(0.0).all())

    def test_invalid_ohlcv_is_rejected_not_repaired(self):
        source = sample_ohlcv()
        source.iloc[10, source.columns.get_loc("Close")] = np.nan
        with self.assertRaisesRegex(ValueError, "non-finite"):
            validate_ohlcv(source)
        source = sample_ohlcv()
        source.iloc[10, source.columns.get_loc("High")] = 1
        with self.assertRaisesRegex(ValueError, "high/low"):
            validate_ohlcv(source)

    def test_duplicate_and_unordered_timestamps_are_rejected(self):
        source = sample_ohlcv()
        duplicate = pd.concat([source.iloc[:10], source.iloc[[9]], source.iloc[10:]])
        with self.assertRaisesRegex(ValueError, "Duplicate"):
            validate_ohlcv(duplicate)
        with self.assertRaisesRegex(ValueError, "ordered"):
            validate_ohlcv(source.iloc[::-1])

    def test_missing_interval_candle_is_rejected(self):
        source = sample_ohlcv()
        with self.assertRaisesRegex(ValueError, "gap"):
            validate_ohlcv(source.drop(source.index[10]), interval="1h")

    def test_valid_interval_sequence_is_accepted(self):
        self.assertEqual(len(validate_ohlcv(sample_ohlcv(), interval="1h")), 80)

    def test_validation_preserves_derived_columns_and_allows_indicator_warmup_nans(self):
        source = sample_ohlcv()
        source["EMA9"] = source["Close"].ewm(span=9, adjust=False).mean()
        source["ATR"] = np.nan
        result = validate_ohlcv(source)
        self.assertIn("EMA9", result.columns)
        self.assertIn("ATR", result.columns)
        self.assertTrue(result["ATR"].isna().all())

    def test_signal_context_requires_a_clear_direction_and_all_timeframes(self):
        complete = {"4h": "NOUSU", "1d": "NOUSU"}
        self.assertTrue(signal_context_is_valid("NOUSU", complete))
        self.assertFalse(signal_context_is_valid("EPÄSELVÄ", complete))
        self.assertFalse(signal_context_is_valid("NOUSU", {"4h": "NOUSU"}))
        self.assertFalse(signal_context_is_valid("NOUSU", {**complete, "4h": "?"}))


class ConservativeSignalGateTests(unittest.TestCase):
    def setUp(self):
        self.bull = {
            "close": 110.0, "ema9": 109.0, "ema21": 108.0, "ema50": 105.0,
            "ema200": 100.0, "rsi": 60.0, "macd_hist": 0.4, "atr": 2.0,
            "atr_pct": 1.8, "adx": 25.0, "pdi": 30.0, "mdi": 15.0,
            "volume_ratio": 0.8,
        }

    def test_buy_requires_all_main_and_higher_timeframe_gates(self):
        decision, reasons = evaluate_signal_gates(
            self.bull, {"4h": "NOUSU", "1d": "NOUSU"}, 0.08, 110.0, 1000.0, 300, 90.0, 112.0
        )
        self.assertEqual(decision, "BUY")
        self.assertEqual(reasons, [])

    def test_sell_is_only_a_directional_spot_signal(self):
        bear = {
            "close": 90.0, "ema9": 91.0, "ema21": 93.0, "ema50": 95.0,
            "ema200": 100.0, "rsi": 40.0, "macd_hist": -0.4, "atr": 2.0,
            "atr_pct": 2.0, "adx": 24.0, "pdi": 12.0, "mdi": 28.0,
            "volume_ratio": 0.9,
        }
        decision, reasons = evaluate_signal_gates(
            bear, {"4h": "LASKU", "1d": "LASKU"}, 0.08, 90.0, 1000.0, 300, 88.0, 110.0
        )
        self.assertEqual(decision, "SELL")
        self.assertEqual(reasons, [])

    def test_missing_or_wide_spread_blocks_signal(self):
        for spread in (np.nan, -0.01, 0.15001):
            decision, _ = evaluate_signal_gates(
                self.bull, {"4h": "NOUSU", "1d": "NOUSU"}, spread, 110.0, 1000.0, 300, 90.0, 112.0
            )
            self.assertEqual(decision, "WAIT")

    def test_volume_below_approved_half_average_blocks_buy(self):
        bar = dict(self.bull, volume_ratio=0.499)
        decision, _ = evaluate_signal_gates(
            bar, {"4h": "NOUSU", "1d": "NOUSU"}, 0.08, 110.0, 1000.0, 300, 90.0, 112.0
        )
        self.assertEqual(decision, "WAIT")

    def test_adx_below_approved_threshold_blocks_buy(self):
        bar = dict(self.bull, adx=17.99)
        decision, _ = evaluate_signal_gates(
            bar, {"4h": "NOUSU", "1d": "NOUSU"}, 0.08, 110.0, 1000.0, 300, 90.0, 112.0
        )
        self.assertEqual(decision, "WAIT")

    def test_disagreeing_or_missing_higher_timeframes_block_signal(self):
        for higher in (
            {"4h": "NOUSU", "1d": "LASKU"},
            {"4h": "NOUSU"},
            {"4h": "NOUSU", "1d": "?"},
        ):
            decision, _ = evaluate_signal_gates(self.bull, higher, 0.08, 110.0, 1000.0, 300, 90.0, 112.0)
            self.assertEqual(decision, "WAIT")

    def test_missing_history_and_overextension_block_signal(self):
        decision, _ = evaluate_signal_gates(
            self.bull, {"4h": "NOUSU", "1d": "NOUSU"}, 0.08, 110.0, 1000.0, 219, 90.0, 112.0
        )
        self.assertEqual(decision, "WAIT")
        bar = dict(self.bull, close=120.0)
        decision, _ = evaluate_signal_gates(
            bar, {"4h": "NOUSU", "1d": "NOUSU"}, 0.08, 110.0, 1000.0, 300, 90.0, 112.0
        )
        self.assertEqual(decision, "WAIT")

    def test_insufficient_room_to_resistance_blocks_buy(self):
        decision, _ = evaluate_signal_gates(
            self.bull, {"4h": "NOUSU", "1d": "NOUSU"}, 0.08, 110.0, 1000.0, 300, 90.0, 110.5
        )
        self.assertEqual(decision, "WAIT")

    def test_round_trip_cost_reward_multiple_blocks_expensive_entry(self):
        low_atr = dict(self.bull, atr=0.01, atr_pct=0.01)
        decision, reasons = evaluate_signal_gates(
            low_atr, {"4h": "NOUSU", "1d": "NOUSU"},
            0.15, 110.0, 1000.0, 300, 109.0, 111.0,
            fee_pct=0.10, slippage_pct=0.05, min_reward_cost_multiple=1.5,
        )
        self.assertEqual(decision, "WAIT")
        self.assertTrue(any("round-trip trading costs" in reason for reason in reasons))

    def test_stale_or_future_binance_trade_blocks_signal(self):
        for age in (30_001, -1, np.nan):
            decision, _ = evaluate_signal_gates(
                self.bull, {"4h": "NOUSU", "1d": "NOUSU"},
                0.08, 110.0, age, 300, 90.0, 112.0,
            )
            self.assertEqual(decision, "WAIT")

    def test_exact_approved_spread_volume_adx_and_trade_age_boundaries_pass(self):
        bar = dict(self.bull, volume_ratio=0.5, adx=18.0)
        decision, reasons = evaluate_signal_gates(
            bar, {"4h": "NOUSU", "1d": "NOUSU"},
            0.15, 110.0, 30_000, 300, 90.0, 112.0,
        )
        self.assertEqual(decision, "BUY")
        self.assertEqual(reasons, [])

    def test_signal_context_requires_exactly_four_hour_and_daily_confirmation(self):
        self.assertTrue(signal_context_is_valid("NOUSU", {"4h": "NOUSU", "1d": "NOUSU"}))
        self.assertFalse(signal_context_is_valid("EPÄSELVÄ", {"4h": "NOUSU", "1d": "NOUSU"}))
        self.assertFalse(signal_context_is_valid("NOUSU", {"4h": "NOUSU", "1d": "LASKU"}))
        self.assertFalse(signal_context_is_valid("NOUSU", {"5m": "NOUSU", "15m": "NOUSU", "1h": "NOUSU", "4h": "NOUSU"}))


class SpotPositionSizingTests(unittest.TestCase):
    def test_buy_position_respects_risk_budget_and_two_sided_costs(self):
        plan = calculate_spot_position(
            "BUY", 100.0, 98.0, 105.0, 10_000.0, 0.5, 25.0,
            0.10, 0.05, 0.10,
        )
        self.assertGreater(plan["quantity"], 0)
        self.assertLessEqual(plan["notional_usdt"], 2_500.0)
        self.assertAlmostEqual(plan["risk_budget_usdt"], 50.0)
        self.assertAlmostEqual(plan["estimated_loss_usdt"], 50.0, places=8)
        self.assertAlmostEqual(plan["per_side_friction_pct"], 0.20, places=12)

    def test_exposure_limit_caps_position_below_risk_budget(self):
        plan = calculate_spot_position(
            "BUY", 100.0, 98.0, 105.0, 10_000.0, 1.0, 10.0,
            0.10, 0.05, 0.10,
        )
        self.assertAlmostEqual(plan["notional_usdt"], 1_000.0, places=8)
        self.assertLess(plan["estimated_loss_usdt"], plan["risk_budget_usdt"])

    def test_sell_never_creates_a_short_position(self):
        plan = calculate_spot_position(
            "SELL", 100.0, 102.0, 95.0, 10_000.0, 0.5, 25.0,
            0.10, 0.05, 0.10,
        )
        self.assertEqual(plan["quantity"], 0.0)
        self.assertEqual(plan["notional_usdt"], 0.0)

    def test_invalid_spread_or_risk_inputs_fail_closed(self):
        for spread, risk in ((0.15001, 0.5), (0.1, 1.01), (np.nan, 0.5)):
            plan = calculate_spot_position(
                "BUY", 100.0, 98.0, 105.0, 10_000.0, risk, 25.0,
                0.10, 0.05, spread,
            )
            self.assertEqual(plan["quantity"], 0.0)


class StreamlitIntegrationSafetyTests(unittest.TestCase):
    def test_streamlit_requires_real_fresh_binance_book_and_trade_data(self):
        app_source = (Path(__file__).resolve().parents[1] / "app.py").read_text(encoding="utf-8")
        self.assertIn("/api/v3/ticker/bookTicker", app_source)
        self.assertIn("/api/v3/aggTrades", app_source)
        self.assertIn('quote["age_ms"]', app_source)
        self.assertIn("evaluate_signal_gates(", app_source)
        self.assertIn('for htf in ["4h", "1d"]:', app_source)

    def test_streamlit_exposes_approved_spot_risk_controls_and_displays_costs(self):
        app_source = (Path(__file__).resolve().parents[1] / "app.py").read_text(encoding="utf-8")
        self.assertIn("[0.25, 0.50, 0.75, 1.00]", app_source)
        self.assertIn("[10, 25, 50]", app_source)
        self.assertIn("fee_pct", app_source)
        self.assertIn("slippage_pct", app_source)
        self.assertIn('ai["risk_plan"]', app_source)
        self.assertIn("estimated_loss_usdt", app_source)
        self.assertIn("estimated_gain_usdt", app_source)

    def test_triangle_trendlines_use_fitted_start_and_end_coordinates(self):
        enriched = add_indicators(sample_ohlcv(80))
        name, score, lines = detect_triangle(enriched)
        self.assertIsInstance(name, str)
        self.assertIsInstance(score, int)
        self.assertIsNotNone(lines)
        self.assertEqual(lines["start_index"], enriched.index[-35])
        self.assertEqual(lines["end_index"], enriched.index[-1])
        for key in ("resistance_start", "resistance_end", "support_start", "support_end"):
            self.assertTrue(np.isfinite(lines[key]))
        app_source = (Path(__file__).resolve().parents[1] / "app.py").read_text(encoding="utf-8")
        self.assertIn('fig.add_shape(', app_source)
        self.assertNotIn('fig.add_hline(y=ai["triangle_lines"]["resistance_line"]', app_source)
        self.assertNotIn('fig.add_hline(y=ai["triangle_lines"]["support_line"]', app_source)

    def test_streamlit_does_not_show_synthetic_confidence_or_short_targets(self):
        app_source = (Path(__file__).resolve().parents[1] / "app.py").read_text(encoding="utf-8")
        self.assertNotIn("confidence", app_source.lower())
        self.assertNotIn("Varmuus", app_source)
        self.assertNotIn("target = price - atr * 2.2", app_source)
        self.assertIn("stop = price - atr * 1.5", app_source)
        self.assertIn("target = price + atr * 2.5", app_source)
        self.assertIn("Spot-only", app_source)


class JavaScriptIndicatorParityTests(unittest.TestCase):
    def test_same_ohlcv_produces_same_indicators_as_javascript(self):
        root = Path(__file__).resolve().parents[1]
        probe = root / "tests" / "engine-parity-probe.js"
        rows = 480
        index = pd.date_range("2026-01-01", periods=rows, freq="h", tz="UTC")
        bars = []
        previous = 100.0
        for i, stamp in enumerate(index):
            close = 110 + i * 0.035 + np.sin(i / 7) * 2.2 + np.sin(i / 29) * 0.7
            open_price = previous + np.sin(i / 5) * 0.12
            high = max(open_price, close) + 0.45 + (i % 5) * 0.025
            low = min(open_price, close) - 0.35 - (i % 3) * 0.03
            volume = 40 + (i % 17) * 2.5 + (i % 7)
            time_ms = int(stamp.timestamp() * 1000)
            bars.append({
                "time": time_ms, "closeTime": time_ms + 3_599_999,
                "open": float(open_price), "high": float(high), "low": float(low),
                "close": float(close), "volume": float(volume),
            })
            previous = close
        process = subprocess.run(
            ["node", str(probe)], input=json.dumps(bars), text=True,
            capture_output=True, cwd=root, check=False,
        )
        self.assertEqual(process.returncode, 0, process.stderr)
        javascript = json.loads(process.stdout)
        frame = pd.DataFrame({
            "Open": [bar["open"] for bar in bars], "High": [bar["high"] for bar in bars],
            "Low": [bar["low"] for bar in bars], "Close": [bar["close"] for bar in bars],
            "Volume": [bar["volume"] for bar in bars],
        }, index=index)
        python = add_indicators(frame)
        mapping = {
            "ema9": "EMA9", "ema21": "EMA21", "ema50": "EMA50", "ema200": "EMA200",
            "rsi": "RSI", "atr": "ATR", "pdi": "PDI", "mdi": "MDI", "adx": "ADX",
            "macd": "MACD", "macdSignal": "MACD_SIGNAL", "macdHist": "MACD_HIST",
            "volumeRatio": "VOLUME_RATIO", "vwap": "VWAP",
        }
        self.assertEqual(len(javascript), len(python))
        for key, column in mapping.items():
            for index_value, js_row in enumerate(javascript):
                expected = js_row[key]
                actual = python[column].iloc[index_value]
                if expected is None:
                    self.assertTrue(np.isnan(actual), f"{column} row {index_value} should be unavailable")
                else:
                    self.assertTrue(
                        np.isclose(float(actual), float(expected), rtol=1e-9, atol=1e-9),
                        f"{column} differs at row {index_value}: Python={actual}, JS={expected}",
                    )


class JavaScriptDecisionParityTests(unittest.TestCase):
    def test_python_and_javascript_share_buy_and_wait_gate_decisions(self):
        bar = {
            "close": 110.0, "ema9": 109.0, "ema21": 108.0, "ema50": 105.0,
            "ema200": 100.0, "rsi": 60.0, "macd_hist": 0.4, "atr": 2.0,
            "atr_pct": 1.8, "adx": 25.0, "pdi": 30.0, "mdi": 15.0,
            "volume_ratio": 0.8,
        }
        higher = {"4h": "NOUSU", "1d": "NOUSU"}
        fixtures = [
            ("BUY", bar, {"4h": "NOUSU", "1d": "NOUSU"}, 0.08, 110.0, 90.0, 112.0),
            ("WAIT", bar, {"4h": "NOUSU", "1d": "NOUSU"}, 0.16, 110.0, 90.0, 112.0),
            ("SELL", {
                "close": 90.0, "ema9": 91.0, "ema21": 92.0, "ema50": 95.0,
                "ema200": 100.0, "rsi": 40.0, "macd_hist": -0.4, "atr": 2.0,
                "atr_pct": 1.8, "adx": 25.0, "pdi": 15.0, "mdi": 30.0,
                "volume_ratio": 0.8,
            }, {"4h": "LASKU", "1d": "LASKU"}, 0.08, 90.0, 88.0, 110.0),
        ]
        for expected, fixture_bar, higher, spread, price, support, resistance in fixtures:
            bid = price * (1 - spread / 200)
            ask = price * (1 + spread / 200)
            market = {
                "bid": bid, "ask": ask, "price": price,
                "closeTime": int(pd.Timestamp.now(tz="UTC").timestamp() * 1000),
            }
            bearish = expected == "SELL"
            main = {
                "bar": {
                    "close": fixture_bar["close"], "ema9": fixture_bar["ema9"], "ema21": fixture_bar["ema21"],
                    "ema50": fixture_bar["ema50"], "ema200": fixture_bar["ema200"], "rsi": fixture_bar["rsi"],
                    "macdHist": fixture_bar["macd_hist"], "atr": fixture_bar["atr"], "atrPct": fixture_bar["atr_pct"],
                    "adx": fixture_bar["adx"], "pdi": fixture_bar["pdi"], "mdi": fixture_bar["mdi"],
                    "volumeRatio": fixture_bar["volume_ratio"],
                },
                "checks": {"bias": "bear" if bearish else "bull", "bull": [], "bear": []},
                "longCore": not bearish, "shortCore": bearish,
                "overextended": False, "highVolatility": False, "support": support,
                "resistance": resistance, "high": {"length": 300},
            }
            js_input = {
                "bars": [],
                "gateFixture": {
                    "main": main,
                    "higher": [{"checks": {"bias": higher["4h"].lower().replace("nousu", "bull").replace("lasku", "bear")}},
                               {"checks": {"bias": higher["1d"].lower().replace("nousu", "bull").replace("lasku", "bear")}}],
                    "market": market,
                    "options": {
                        "feePct": 0.10, "slippagePct": 0.05, "minRewardCostMultiple": 1.5,
                        "capital": 1000.0, "riskPct": 0.5, "maxExposurePct": 25.0,
                    },
                },
            }
            process = subprocess.run(
                ["node", str(Path(__file__).resolve().parents[1] / "tests" / "engine-parity-probe.js")],
                input=json.dumps(js_input), text=True, capture_output=True,
                cwd=Path(__file__).resolve().parents[1], check=False,
            )
            self.assertEqual(process.returncode, 0, process.stderr)
            javascript = json.loads(process.stdout)["decision"]
            python, _ = evaluate_signal_gates(
                fixture_bar, higher, spread, price, 1000.0, 300, support, resistance,
                fee_pct=0.10, slippage_pct=0.05, min_reward_cost_multiple=1.5,
            )
            self.assertEqual(javascript["direction"], expected)
            self.assertEqual(python, expected)
            if expected == "BUY":
                risk = calculate_spot_position(
                    "BUY", price, price - 1.5 * fixture_bar["atr"], price + 2.5 * fixture_bar["atr"],
                    1000.0, 0.5, 25.0, 0.10, 0.05, spread,
                )
                for js_key, py_key in (
                    ("qty", "quantity"), ("notional", "notional_usdt"),
                    ("estimatedLoss", "estimated_loss_usdt"), ("estimatedGain", "estimated_gain_usdt"),
                ):
                    self.assertTrue(np.isclose(javascript[js_key], risk[py_key], rtol=1e-10, atol=1e-10),
                                    f"{js_key} differs: JS={javascript[js_key]}, Python={risk[py_key]}")
            if expected == "SELL":
                self.assertEqual(javascript["qty"], 0)
                self.assertEqual(calculate_spot_position(
                    "SELL", price, None, None, 1000.0, 0.5, 25.0, 0.10, 0.05, spread
                )["quantity"], 0)


if __name__ == "__main__":
    unittest.main()
