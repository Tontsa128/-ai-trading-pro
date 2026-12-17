"""Causal and validated technical indicators for the legacy Streamlit app.

Warm-up values remain NaN. No indicator may read future rows or silently
replace invalid market observations with zeroes or future-derived values.

This module also hosts the small pure helpers app.py needs but cannot unit
test itself (importing app.py runs the Streamlit UI): the atomic JSON
writer for the learning file and the bounded learning adjustment.
"""
import json
import os
import tempfile

import numpy as np
import pandas as pd

# The Streamlit "learning" adjustment is experimental and unvalidated:
# labels are manual win/loss clicks with no decay, no hold-out check and
# no statistical test. Its score effect is therefore hard-capped so it can
# never dominate the indicator score, whatever the history contains.
LEARNING_MAX_ADJUSTMENT = 12
LEARNING_SCAN_LIMIT = 120
LEARNING_HISTORY_LIMIT = 300

OHLCV_COLUMNS = ("Open", "High", "Low", "Close", "Volume")
REQUIRED_HIGHER_TIMEFRAMES = {"5m", "15m", "1h", "4h"}
DIRECTIONAL_BIASES = {"VAHVA NOUSU", "NOUSU", "VAHVA LASKU", "LASKU"}
INTERVALS = {
    "1m": pd.Timedelta(minutes=1),
    "3m": pd.Timedelta(minutes=3),
    "5m": pd.Timedelta(minutes=5),
    "15m": pd.Timedelta(minutes=15),
    "1h": pd.Timedelta(hours=1),
    "4h": pd.Timedelta(hours=4),
    "1d": pd.Timedelta(days=1),
}


def validate_ohlcv(df: pd.DataFrame, interval: str | None = None) -> pd.DataFrame:
    """Validate ordered, unique, finite and internally consistent OHLCV bars.

    If an interval is supplied, missing or duplicated time slots fail closed.
    The function returns a defensive copy and never repairs market data.
    """
    if not isinstance(df, pd.DataFrame) or df.empty:
        raise ValueError("OHLCV-data is empty or is not a DataFrame.")

    missing = set(OHLCV_COLUMNS).difference(df.columns)
    if missing:
        raise ValueError(f"Missing OHLCV columns: {', '.join(sorted(missing))}")

    if not isinstance(df.index, pd.DatetimeIndex):
        raise ValueError("OHLCV index must be a DatetimeIndex.")
    if df.index.hasnans:
        raise ValueError("OHLCV timestamps contain NaT.")
    if df.index.has_duplicates:
        raise ValueError("Duplicate OHLCV candle timestamps detected.")
    if not df.index.is_monotonic_increasing:
        raise ValueError("OHLCV candles are not ordered by timestamp.")

    # Preserve derived indicator columns when callers validate an enriched frame.
    # Only raw OHLCV fields are subject to the finite-value requirement; indicator
    # warm-up NaNs are expected and must not be mistaken for invalid market data.
    result = df.copy()
    for column in OHLCV_COLUMNS:
        result[column] = pd.to_numeric(result[column], errors="raise")

    values = result.loc[:, list(OHLCV_COLUMNS)].to_numpy(dtype=float)
    if not np.isfinite(values).all():
        raise ValueError("OHLCV contains missing or non-finite values.")
    if (result[["Open", "High", "Low", "Close"]] <= 0).any().any():
        raise ValueError("OHLC prices must be greater than zero.")
    if (result["Volume"] < 0).any():
        raise ValueError("Volume cannot be negative.")
    invalid_high = result["High"] < result[["Open", "Close", "Low"]].max(axis=1)
    invalid_low = result["Low"] > result[["Open", "Close", "High"]].min(axis=1)
    if invalid_high.any() or invalid_low.any():
        raise ValueError("OHLC candle high/low is inconsistent with open/close.")

    if interval is not None:
        expected = INTERVALS.get(interval)
        if expected is None:
            raise ValueError(f"Unsupported candle interval: {interval}")
        if len(result) > 1 and not result.index.to_series().diff().iloc[1:].eq(expected).all():
            raise ValueError(f"OHLCV candle sequence contains a gap for interval {interval}.")

    return result


def signal_context_is_valid(bias: str, details: dict[str, str]) -> bool:
    """Allow directional signals only with complete higher-timeframe context."""
    return (
        bias in DIRECTIONAL_BIASES
        and set(details) == REQUIRED_HIGHER_TIMEFRAMES
        and all(value in ("NOUSU", "LASKU", "EPÄSELVÄ") for value in details.values())
    )


def rsi(close: pd.Series, period: int = 14) -> pd.Series:
    """Return exponentially smoothed RSI with mathematically correct edge cases."""
    if period < 1:
        raise ValueError("period must be >= 1")
    values = pd.to_numeric(close, errors="raise")
    if not np.isfinite(values.dropna().to_numpy(dtype=float)).all():
        raise ValueError("RSI input contains non-finite values.")

    delta = values.diff()
    gain = delta.clip(lower=0)
    loss = -delta.clip(upper=0)
    avg_gain = gain.ewm(alpha=1 / period, adjust=False).mean()
    avg_loss = loss.ewm(alpha=1 / period, adjust=False).mean()

    result = pd.Series(np.nan, index=values.index, dtype=float)
    valid = avg_gain.notna() & avg_loss.notna()
    flat = valid & avg_gain.eq(0) & avg_loss.eq(0)
    gains_only = valid & avg_gain.gt(0) & avg_loss.eq(0)
    losses_only = valid & avg_gain.eq(0) & avg_loss.gt(0)
    regular = valid & avg_gain.gt(0) & avg_loss.gt(0)

    result.loc[flat] = 50.0
    result.loc[gains_only] = 100.0
    result.loc[losses_only] = 0.0
    relative_strength = avg_gain.loc[regular] / avg_loss.loc[regular]
    result.loc[regular] = 100.0 - (100.0 / (1.0 + relative_strength))
    return result.clip(0, 100)


def anchored_vwap(df: pd.DataFrame) -> pd.Series:
    """Day-anchored VWAP: cumulative typical-price VWAP within each
    calendar day of the index (Europe/Helsinki in app.py), resetting at
    midnight.

    The previous version accumulated over the whole fetched window, so the
    same candle got a different VWAP depending on how many candles the UI
    happened to fetch (the "Kynttilöitä" slider). Anchoring to the day
    makes the value depend only on that day's candles. Days whose volume
    is still zero yield NaN (never forward-filled from the previous day),
    so callers fail closed instead of scoring against a stale VWAP.
    """
    typical_price = (df["High"] + df["Low"] + df["Close"]) / 3
    day = df.index.normalize()
    cumulative_volume = df["Volume"].groupby(day).cumsum().replace(0, np.nan)
    cumulative_value = (typical_price * df["Volume"]).groupby(day).cumsum()
    return cumulative_value / cumulative_volume


def atomic_write_json(path, payload) -> None:
    """Write JSON atomically: temp file in the same directory, flush +
    fsync, then os.replace, so a crash mid-write cannot truncate or
    corrupt the previous file. Raises on failure and removes the temp
    file; the original file is left untouched."""
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    fd, temporary_path = tempfile.mkstemp(
        dir=directory, prefix=".learning-", suffix=".tmp"
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary_path, path)
    except BaseException:
        try:
            os.unlink(temporary_path)
        except OSError:
            pass
        raise
    # Best effort: persist the directory entry itself. Some platforms
    # cannot fsync a directory; the file contents are already durable.
    try:
        directory_fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    except OSError:
        pass


def learning_adjustment(history, signature, max_adjustment=LEARNING_MAX_ADJUSTMENT):
    """Bounded experimental learning adjustment -> (adjustment, matches).

    Each similar past manual label moves the score 2 points further in the
    recorded direction on a win and 2 points back on a loss. The total is
    hard-capped at +/-max_adjustment (default LEARNING_MAX_ADJUSTMENT).
    Opposite-direction history never adjusts the signal. This is a
    heuristic over manual labels, not a validated model.
    """
    if max_adjustment < 0:
        raise ValueError("max_adjustment must be >= 0")
    direction_sign = {"OSTA": 1, "MYY": -1}.get(signature.get("direction"), 0)
    if direction_sign == 0 or not isinstance(history, list):
        return 0, 0
    adjustment = 0
    matches = 0
    for item in history[-LEARNING_SCAN_LIMIT:]:
        if not isinstance(item, dict):
            continue
        features = item.get("features", {})
        if not isinstance(features, dict):
            continue
        if features.get("direction") != signature.get("direction"):
            continue
        similarity = sum(
            1 for key in ("bias", "structure", "triangle", "direction")
            if features.get(key) == signature.get(key)
        )
        if similarity >= 2:
            matches += 1
            if item.get("result") == "win":
                adjustment += 2 * direction_sign
            elif item.get("result") == "loss":
                adjustment -= 2 * direction_sign
    return max(-max_adjustment, min(max_adjustment, adjustment)), matches


def add_indicators(df: pd.DataFrame) -> pd.DataFrame:
    """Add causal EMA, RSI, MACD, ATR, volume average and day-anchored VWAP."""
    result = validate_ohlcv(df)

    result["EMA9"] = result["Close"].ewm(span=9, adjust=False).mean()
    result["EMA21"] = result["Close"].ewm(span=21, adjust=False).mean()
    result["EMA50"] = result["Close"].ewm(span=50, adjust=False).mean()
    result["EMA100"] = result["Close"].ewm(span=100, adjust=False).mean()

    result["RSI"] = rsi(result["Close"])

    ema12 = result["Close"].ewm(span=12, adjust=False).mean()
    ema26 = result["Close"].ewm(span=26, adjust=False).mean()
    result["MACD"] = ema12 - ema26
    result["MACD_SIGNAL"] = result["MACD"].ewm(span=9, adjust=False).mean()
    result["MACD_HIST"] = result["MACD"] - result["MACD_SIGNAL"]

    previous_close = result["Close"].shift(1)
    true_range = pd.concat(
        [
            result["High"] - result["Low"],
            (result["High"] - previous_close).abs(),
            (result["Low"] - previous_close).abs(),
        ],
        axis=1,
    ).max(axis=1)
    result["ATR"] = true_range.rolling(14, min_periods=14).mean()
    result["VOL_MA"] = result["Volume"].rolling(20, min_periods=20).mean()

    result["VWAP"] = anchored_vwap(result)

    return result
