import json
import os
import tempfile
import unittest
from pathlib import Path

import numpy as np
import pandas as pd

from radar_indicators import (
    LEARNING_MAX_ADJUSTMENT,
    add_indicators,
    anchored_vwap,
    atomic_write_json,
    learning_adjustment,
    rsi,
    signal_context_is_valid,
    validate_ohlcv,
)


def sample_ohlcv(rows=80):
    index = pd.date_range("2026-01-01", periods=rows, freq="h", tz="UTC")
    close = pd.Series([100 + i * 0.17 + np.sin(i / 3) for i in range(rows)], index=index)
    return pd.DataFrame(
        {
            "Open": close - 0.2,
            "High": close + 0.8,
            "Low": close - 0.9,
            "Close": close,
            "Volume": [10 + (i % 7) for i in range(rows)],
        },
        index=index,
    )


class CausalIndicatorTests(unittest.TestCase):
    def test_rolling_warmup_is_not_backfilled(self):
        result = add_indicators(sample_ohlcv())
        self.assertTrue(result["ATR"].iloc[:13].isna().all())
        self.assertTrue(np.isfinite(result["ATR"].iloc[13]))
        self.assertTrue(result["VOL_MA"].iloc[:19].isna().all())
        self.assertTrue(np.isfinite(result["VOL_MA"].iloc[19]))

    def test_prefix_results_do_not_depend_on_future_rows(self):
        source = sample_ohlcv()
        full = add_indicators(source)
        columns = ["EMA9", "EMA21", "EMA50", "EMA100", "RSI", "MACD",
                   "MACD_SIGNAL", "MACD_HIST", "ATR", "VOL_MA", "VWAP"]

        for end in (20, 35, 55, 79):
            prefix = add_indicators(source.iloc[: end + 1])
            pd.testing.assert_frame_equal(
                full.loc[prefix.index, columns],
                prefix[columns],
                check_exact=False,
                rtol=1e-12,
                atol=1e-12,
            )

    def test_vwap_never_backfills_from_first_positive_volume(self):
        source = sample_ohlcv(30)
        source.loc[source.index[:3], "Volume"] = 0
        result = add_indicators(source)
        self.assertTrue(result["VWAP"].iloc[:3].isna().all())
        self.assertTrue(np.isfinite(result["VWAP"].iloc[3]))
        self.assertTrue(result["VWAP"].iloc[3:].notna().all())

    def test_all_zero_volume_keeps_vwap_unavailable(self):
        source = sample_ohlcv(30)
        source["Volume"] = 0
        self.assertTrue(add_indicators(source)["VWAP"].isna().all())

    def test_vwap_anchors_to_calendar_day_not_fetch_window(self):
        # Day 1 trades around 100, day 2 around 200. The first day-2 VWAP
        # must be that candle's own typical price; the old window-cumulative
        # VWAP would have dragged it toward day 1 depending on fetch length.
        index = pd.DatetimeIndex([
            "2026-01-01 22:00", "2026-01-01 23:00",
            "2026-01-02 00:00", "2026-01-02 01:00",
        ], tz="Europe/Helsinki")
        frame = pd.DataFrame(
            {
                "Open": [100.0, 100.0, 200.0, 210.0],
                "High": [101.0, 101.0, 201.0, 211.0],
                "Low": [99.0, 99.0, 199.0, 209.0],
                "Close": [100.0, 100.0, 200.0, 210.0],
                "Volume": [10.0, 10.0, 10.0, 30.0],
            },
            index=index,
        )
        vwap = anchored_vwap(frame)
        self.assertAlmostEqual(vwap.iloc[0], 100.0)
        self.assertAlmostEqual(vwap.iloc[2], 200.0, msg="VWAP must reset at midnight")
        # (200*10 + 210*30) / 40 within day 2 only.
        self.assertAlmostEqual(vwap.iloc[3], 207.5)
        # Fetching extra earlier days must not change day-2 values.
        earlier = frame.iloc[:2].copy()
        earlier.index = earlier.index - pd.Timedelta(days=1)
        extended = pd.concat([earlier, frame])
        pd.testing.assert_series_equal(
            anchored_vwap(extended).iloc[2:], vwap, check_names=False
        )

    def test_vwap_zero_volume_day_is_nan_not_forward_filled(self):
        index = pd.DatetimeIndex(
            ["2026-01-01 23:00", "2026-01-02 00:00", "2026-01-02 01:00"],
            tz="Europe/Helsinki",
        )
        frame = pd.DataFrame(
            {
                "Open": [100.0, 200.0, 200.0],
                "High": [101.0, 201.0, 201.0],
                "Low": [99.0, 199.0, 199.0],
                "Close": [100.0, 200.0, 200.0],
                "Volume": [10.0, 0.0, 5.0],
            },
            index=index,
        )
        vwap = anchored_vwap(frame)
        self.assertTrue(np.isnan(vwap.iloc[1]),
                        "new day with no volume yet must not reuse yesterday's VWAP")
        self.assertAlmostEqual(vwap.iloc[2], 200.0)

    def test_warmup_is_the_only_expected_rolling_gap(self):
        result = add_indicators(sample_ohlcv())
        self.assertTrue(result["ATR"].iloc[13:].notna().all())
        self.assertTrue(result["VOL_MA"].iloc[19:].notna().all())
        self.assertTrue(result["VWAP"].notna().all())

    def test_rsi_flat_market_is_fifty_after_initial_delta(self):
        result = rsi(pd.Series([100.0] * 20))
        self.assertTrue(result.iloc[1:].eq(50.0).all())
        self.assertTrue(np.isnan(result.iloc[0]))

    def test_rsi_uninterrupted_rise_is_one_hundred(self):
        result = rsi(pd.Series(np.arange(1.0, 21.0)))
        self.assertTrue(result.iloc[1:].eq(100.0).all())

    def test_rsi_uninterrupted_fall_is_zero(self):
        result = rsi(pd.Series(np.arange(20.0, 0.0, -1.0)))
        self.assertTrue(result.iloc[1:].eq(0.0).all())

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
        source = source.drop(source.index[10])
        with self.assertRaisesRegex(ValueError, "gap"):
            validate_ohlcv(source, interval="1h")

    def test_valid_interval_sequence_is_accepted(self):
        result = validate_ohlcv(sample_ohlcv(), interval="1h")
        self.assertEqual(len(result), 80)

    def test_validation_preserves_derived_columns_and_allows_indicator_warmup_nans(self):
        source = sample_ohlcv()
        source["EMA9"] = source["Close"].ewm(span=9, adjust=False).mean()
        source["ATR"] = np.nan
        result = validate_ohlcv(source)
        self.assertIn("EMA9", result.columns)
        self.assertIn("ATR", result.columns)
        self.assertTrue(result["ATR"].isna().all())

    def test_signal_context_requires_a_clear_direction_and_all_timeframes(self):
        complete = {"5m": "NOUSU", "15m": "NOUSU", "1h": "LASKU", "4h": "NOUSU"}
        self.assertTrue(signal_context_is_valid("NOUSU", complete))
        self.assertFalse(signal_context_is_valid("EPÄSELVÄ", complete))
        self.assertFalse(signal_context_is_valid("NOUSU", {"1h": "NOUSU", "4h": "NOUSU"}))
        invalid = {**complete, "4h": "?"}
        self.assertFalse(signal_context_is_valid("NOUSU", invalid))


class AtomicWriteJsonTests(unittest.TestCase):
    def test_write_overwrite_and_no_temp_leftovers(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "nested" / "learning.json"
            atomic_write_json(path, [{"result": "win"}])
            self.assertEqual(json.loads(path.read_text(encoding="utf-8")),
                             [{"result": "win"}])
            atomic_write_json(path, [{"result": "loss"}, {"result": "win"}])
            self.assertEqual(len(json.loads(path.read_text(encoding="utf-8"))), 2)
            leftovers = [p for p in Path(directory).rglob("*") if p.suffix == ".tmp"]
            self.assertEqual(leftovers, [], "temp file must be replaced, not left behind")

    def test_failed_write_leaves_original_intact(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "learning.json"
            atomic_write_json(path, [{"result": "win"}])
            original = path.read_text(encoding="utf-8")
            with self.assertRaises(TypeError):
                atomic_write_json(path, [{"bad": object()}])
            self.assertEqual(path.read_text(encoding="utf-8"), original,
                             "a failed write must not truncate the previous history")
            self.assertEqual(os.listdir(directory), ["learning.json"])


class LearningAdjustmentTests(unittest.TestCase):
    SIGNATURE = {"bias": "NOUSU", "structure": "HH/HL",
                 "triangle": "ei", "direction": "OSTA"}

    def history(self, result, count, direction="OSTA"):
        return [{"result": result,
                 "features": {**self.SIGNATURE, "direction": direction}}
                for _ in range(count)]

    def test_adjustment_is_hard_capped(self):
        adjustment, matches = learning_adjustment(
            self.history("win", 100), self.SIGNATURE)
        self.assertEqual(adjustment, LEARNING_MAX_ADJUSTMENT)
        self.assertEqual(matches, 100)
        adjustment, _ = learning_adjustment(
            self.history("loss", 100), self.SIGNATURE)
        self.assertEqual(adjustment, -LEARNING_MAX_ADJUSTMENT)

    def test_sell_wins_push_score_down_not_up(self):
        signature = {**self.SIGNATURE, "direction": "MYY"}
        adjustment, matches = learning_adjustment(
            self.history("win", 3, direction="MYY"), signature)
        self.assertEqual((adjustment, matches), (-6, 3))

    def test_opposite_direction_and_dissimilar_history_ignored(self):
        history = self.history("win", 5, direction="MYY")
        history += [{"result": "win", "features": {
            "bias": "LASKU", "structure": "LL/LH",
            "triangle": "kyllä", "direction": "OSTA"}}]
        history += ["not-a-dict", {"result": "win", "features": "nope"}]
        adjustment, matches = learning_adjustment(history, self.SIGNATURE)
        self.assertEqual((adjustment, matches), (0, 0))

    def test_no_direction_no_adjustment(self):
        signature = {**self.SIGNATURE, "direction": "ODOTA"}
        self.assertEqual(
            learning_adjustment(self.history("win", 5), signature), (0, 0))


if __name__ == "__main__":
    unittest.main()
