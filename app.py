# -*- coding: utf-8 -*-

from datetime import datetime
from zoneinfo import ZoneInfo
import time
import json
import os
import requests
import numpy as np
import pandas as pd
import plotly.graph_objects as go
import streamlit as st
from radar_indicators import (
    LEARNING_HISTORY_LIMIT,
    LEARNING_MAX_ADJUSTMENT,
    add_indicators,
    atomic_write_json,
    learning_adjustment,
    signal_context_is_valid,
    validate_ohlcv,
)


# ============================================================
# RAHASAMPO RADAR V26 PRO
# Opetustyökalu / treidausavustaja.
# Ei sijoitusneuvo. Ei tee oikeita kauppoja.
# ============================================================

APP_TZ = "Europe/Helsinki"
LEARNING_FILE = "learning_v26.json"

st.set_page_config(
    page_title="Rahasampo Radar V26 PRO",
    page_icon="💰",
    layout="wide",
    initial_sidebar_state="expanded",
)

st.markdown("""
<style>
.block-container {padding-top:0.25rem;padding-left:0.8rem;padding-right:0.8rem;}
h1 {font-size:1.45rem!important;}
[data-testid="stMetricValue"] {font-size:1.15rem!important;}
.signal{
    border-radius:18px;
    padding:18px;
    font-size:34px;
    font-weight:900;
    text-align:center;
    margin:8px 0 12px 0;
    letter-spacing:0.5px;
}
.buy{background:linear-gradient(90deg,#047857,#22c55e);color:white;}
.sell{background:linear-gradient(90deg,#991b1b,#ef4444);color:white;}
.watchbuy{background:linear-gradient(90deg,#dcfce7,#86efac);color:#052e16;}
.watchsell{background:linear-gradient(90deg,#fee2e2,#fca5a5);color:#450a0a;}
.wait{background:linear-gradient(90deg,#facc15,#d97706);color:#111827;}
.notrade{background:linear-gradient(90deg,#334155,#94a3b8);color:white;}
.card{
    background:#111936;
    border:1px solid #26345e;
    border-radius:16px;
    padding:14px;
    color:white;
    margin-bottom:10px;
}
.good{color:#22c55e;font-weight:800;}
.bad{color:#ef4444;font-weight:800;}
.neutral{color:#facc15;font-weight:800;}
</style>
""", unsafe_allow_html=True)


SYMBOLS = {
    "BTC / USDT": "BTCUSDT",
    "ETH / USDT": "ETHUSDT",
    "SOL / USDT": "SOLUSDT",
    "BNB / USDT": "BNBUSDT",
    "XRP / USDT": "XRPUSDT",
    "DOGE / USDT": "DOGEUSDT",
}

TIMEFRAMES = ["1m", "3m", "5m", "15m"]


def now_local():
    return datetime.now(ZoneInfo(APP_TZ)).strftime("%H:%M:%S")


def init_state():
    defaults = {
        "df": None,
        "key": "",
        "memory": [],
        "last_error": "",
        "last_level": "ODOTA",
        "last_score": 0,
    }
    for k, v in defaults.items():
        if k not in st.session_state:
            st.session_state[k] = v


init_state()


# ============================================================
# SIDEBAR
# ============================================================

st.sidebar.title("💰 Rahasampo Radar V26 PRO")

selected_name = st.sidebar.selectbox("Kohde", list(SYMBOLS.keys()), index=0)
symbol = SYMBOLS[selected_name]

tf = st.sidebar.radio("Aikaväli", TIMEFRAMES, index=0)
refresh = st.sidebar.radio("Live-päivitys", [2, 3, 5, 10], index=0)
candles = st.sidebar.slider("Kynttilöitä", 80, 300, 170, 10)

st.sidebar.divider()

show_fast = st.sidebar.checkbox("EMA9 / EMA21", True)
show_slow = st.sidebar.checkbox("EMA50 / EMA100", True)
show_vwap = st.sidebar.checkbox("VWAP (päiväankkuroitu)", False)
show_levels = st.sidebar.checkbox("Support / Resistance", True)
show_patterns = st.sidebar.checkbox("Pattern-merkinnät", True)
live_on = st.sidebar.toggle("Live päällä", True)

st.sidebar.divider()
learning_on = st.sidebar.toggle("Oppiminen päällä (kokeellinen)", True)
st.sidebar.caption(
    "Oppiminen on kokeellinen ja validoimaton: se perustuu manuaalisiin "
    "onnistui/epäonnistui-merkintöihin ilman tilastollista tarkistusta. "
    f"Sen vaikutus scoreen on rajattu välille ±{LEARNING_MAX_ADJUSTMENT} pistettä."
)

if st.sidebar.button("🔄 Resetoi data"):
    st.session_state.df = None
    st.session_state.memory = []
    st.session_state.last_error = ""
    st.rerun()

if st.sidebar.button("🧠 Tyhjennä oppimismuisti"):
    if os.path.exists(LEARNING_FILE):
        os.remove(LEARNING_FILE)
    st.session_state.memory = []
    st.rerun()


new_key = f"{symbol}_{tf}_{candles}"
if st.session_state.key != new_key:
    st.session_state.key = new_key
    st.session_state.df = None
    st.session_state.last_error = ""


# ============================================================
# DATA
# ============================================================

@st.cache_data(ttl=2, show_spinner=False)
def get_klines(symbol_code, interval_code, limit_count):
    urls = [
        "https://api.binance.com/api/v3/klines",
        "https://api1.binance.com/api/v3/klines",
        "https://api2.binance.com/api/v3/klines",
        "https://api3.binance.com/api/v3/klines",
        "https://data-api.binance.vision/api/v3/klines",
    ]

    last_error = ""

    for url in urls:
        try:
            r = requests.get(
                url,
                params={
                    "symbol": symbol_code,
                    "interval": interval_code,
                    "limit": int(limit_count),
                },
                timeout=8,
                headers={"User-Agent": "Mozilla/5.0"},
            )

            if r.status_code != 200:
                last_error = f"{r.status_code}: {r.text[:120]}"
                continue

            raw = r.json()
            if not isinstance(raw, list):
                raise ValueError("Binance returned an invalid kline payload.")

            now_ms = int(pd.Timestamp.now(tz="UTC").timestamp() * 1000)
            rows = []
            for k in raw:
                if not isinstance(k, list) or len(k) < 7:
                    raise ValueError("Binance returned a malformed kline.")
                # Binance kline field 6 is close time. Never score an open candle.
                if int(k[6]) >= now_ms:
                    continue
                rows.append({
                    "Date": pd.to_datetime(k[0], unit="ms", utc=True).tz_convert(APP_TZ),
                    "Open": float(k[1]),
                    "High": float(k[2]),
                    "Low": float(k[3]),
                    "Close": float(k[4]),
                    "Volume": float(k[5]),
                })

            if not rows:
                raise ValueError("Binance returned no fully closed candles.")

            frame = pd.DataFrame(rows).set_index("Date")
            return validate_ohlcv(frame, interval=interval_code)

        except Exception as e:
            last_error = str(e)

    raise RuntimeError(last_error)


def load_data():
    try:
        if st.session_state.df is None:
            st.session_state.df = get_klines(symbol, tf, max(candles + 230, 420))
        else:
            latest = get_klines(symbol, tf, 10)
            df = pd.concat([st.session_state.df, latest])
            df = df[~df.index.duplicated(keep="last")]
            df = df.sort_index().tail(max(candles + 230, 420))
            st.session_state.df = validate_ohlcv(df, interval=tf)

        st.session_state.last_error = ""
        return st.session_state.df.copy(), "Binance live OHLC"

    except Exception as e:
        # Never substitute generated or stale candles for live market data.
        # A failed feed must stop signal generation for this render.
        st.session_state.last_error = str(e)
        return pd.DataFrame(columns=["Open", "High", "Low", "Close", "Volume"]), "MARKKINADATA EI SAATAVILLA"


# ============================================================
# INDICATORS (causal calculations; see radar_indicators.py)
# ============================================================

@st.cache_data(ttl=20, show_spinner=False)
def higher_tf_bias(symbol_code):
    result = {}

    for htf in ["5m", "15m", "1h", "4h"]:
        try:
            d = add_indicators(get_klines(symbol_code, htf, 180))
            if len(d) < 101:
                raise ValueError("Not enough closed candles for higher-timeframe indicators.")
            last = d.iloc[-1]

            if not np.isfinite([last.EMA50, last.EMA100, last.Close]).all():
                raise ValueError("Higher-timeframe indicators are not ready.")

            if last.Close > last.EMA50 > last.EMA100:
                result[htf] = "NOUSU"
            elif last.Close < last.EMA50 < last.EMA100:
                result[htf] = "LASKU"
            else:
                result[htf] = "EPÄSELVÄ"

        except Exception:
            result[htf] = "?"

    bull = sum(v == "NOUSU" for v in result.values())
    bear = sum(v == "LASKU" for v in result.values())

    # A tie (e.g. 2-2) is not a bullish majority: it must stay EPÄSELVÄ
    # so the signal context fails closed instead of inventing a direction.
    if bull >= 3 and bull > bear:
        return "VAHVA NOUSU", result
    if bear >= 3 and bear > bull:
        return "VAHVA LASKU", result
    if bull >= 2 and bull > bear:
        return "NOUSU", result
    if bear >= 2 and bear > bull:
        return "LASKU", result

    return "EPÄSELVÄ", result


# ============================================================
# PATTERN ENGINE
# ============================================================

def support_resistance(df):
    d = df.tail(120)
    return (
        float(d["Low"].quantile(0.08)),
        float(d["High"].quantile(0.92)),
        float(d["Close"].median()),
    )


def range_filter(df):
    d = df.tail(50)
    price = float(df.Close.iloc[-1])
    range_pct = (d.High.max() - d.Low.min()) / price
    ema_gap = abs(df.EMA50.iloc[-1] - df.EMA100.iloc[-1]) / price
    return range_pct < 0.0026 and ema_gap < 0.0013


def market_structure(df):
    d = df.tail(35)

    high_now = d.High.tail(8).max()
    high_prev = d.High.iloc[:-8].tail(12).max()
    low_now = d.Low.tail(8).min()
    low_prev = d.Low.iloc[:-8].tail(12).min()

    if high_now > high_prev and low_now > low_prev:
        return "HH/HL nousurakenne", 16

    if high_now < high_prev and low_now < low_prev:
        return "LH/LL laskurakenne", -16

    if high_now > high_prev and low_now < low_prev:
        return "Laaja volatiliteetti / epäselvä", 0

    return "RANGE / sivuttaisrakenne", 0


def candle_power(df):
    c = df.iloc[-1]
    body = abs(c.Close - c.Open)
    rng = max(c.High - c.Low, 1e-9)
    ratio = body / rng

    if c.Close > c.Open:
        if ratio > 0.78:
            return "BUYERS 1", 16, "Ostajat hallitsevat kynttilää täysin"
        if ratio > 0.55:
            return "BUYERS 2", 11, "Ostajat vahvoja"
        if ratio > 0.32:
            return "BUYERS 3", 6, "Ostajat hieman vahvempia"
        return "BUYERS 4", 2, "Vihreä, mutta epävarma"

    if c.Close < c.Open:
        if ratio > 0.78:
            return "SELLERS 1", -16, "Myyjät hallitsevat kynttilää täysin"
        if ratio > 0.55:
            return "SELLERS 2", -11, "Myyjät vahvoja"
        if ratio > 0.32:
            return "SELLERS 3", -6, "Myyjät hieman vahvempia"
        return "SELLERS 4", -2, "Punainen, mutta epävarma"

    return "NEUTRAL", 0, "Doji / tasapaino"


def candle_pattern_score(df):
    if len(df) < 8:
        return 0, []

    score = 0
    notes = []

    c = df.iloc[-1]
    p = df.iloc[-2]
    p2 = df.iloc[-3]

    body = abs(c.Close - c.Open)
    rng = max(c.High - c.Low, 1e-9)
    upper = c.High - max(c.Open, c.Close)
    lower = min(c.Open, c.Close) - c.Low

    green = c.Close > c.Open
    red = c.Close < c.Open
    p_green = p.Close > p.Open
    p_red = p.Close < p.Open

    short_trend_up = df.Close.tail(8).mean() > df.Close.tail(20).mean()
    short_trend_down = df.Close.tail(8).mean() < df.Close.tail(20).mean()

    if body / rng < 0.12:
        notes.append("Doji / markkina epäröi")

    if green and body / rng > 0.70:
        score += 18
        notes.append("Bullish Marubozu / vahva vihreä momentum")

    if red and body / rng > 0.70:
        score -= 18
        notes.append("Bearish Marubozu / vahva punainen momentum")

    if green and lower > body * 2 and short_trend_down:
        score += 20
        notes.append("Hammer laskun jälkeen → bullish reversal")

    if red and upper > body * 2 and short_trend_up:
        score -= 20
        notes.append("Shooting Star nousun jälkeen → bearish reversal")

    if p_red and green and c.Close > p.Open and c.Open <= p.Close:
        score += 24
        notes.append("Bullish Engulfing")

    if p_green and red and c.Close < p.Open and c.Open >= p.Close:
        score -= 24
        notes.append("Bearish Engulfing")

    if p2.Close < p2.Open and abs(p.Close - p.Open) < abs(p2.Close - p2.Open) * 0.55 and green:
        score += 18
        notes.append("Morning Star -tyyppinen nousukäännös")

    if p2.Close > p2.Open and abs(p.Close - p.Open) < abs(p2.Close - p2.Open) * 0.55 and red:
        score -= 18
        notes.append("Evening Star -tyyppinen laskukäännös")

    last3 = df.tail(3)

    if all(last3["Close"] > last3["Open"]) and last3["Close"].is_monotonic_increasing:
        score += 18
        notes.append("Three White Soldiers / ostajat painavat")

    if all(last3["Close"] < last3["Open"]) and last3["Close"].is_monotonic_decreasing:
        score -= 18
        notes.append("Three Black Crows / myyjät painavat")

    return score, notes


def detect_triangle(df):
    if len(df) < 40:
        return "Ei tarpeeksi dataa", 0, None

    d = df.tail(35).copy()
    x = np.arange(len(d))

    highs = d["High"].values
    lows = d["Low"].values

    high_slope, high_intercept = np.polyfit(x, highs, 1)
    low_slope, low_intercept = np.polyfit(x, lows, 1)

    price = float(d.Close.iloc[-1])
    atr = max(float(d.ATR.iloc[-1]), price * 0.001)

    flat_limit = atr * 0.018
    slope_strength = atr * 0.025

    resistance_line = high_slope * x[-1] + high_intercept
    support_line = low_slope * x[-1] + low_intercept

    breakout_up = d.Close.iloc[-1] > resistance_line + atr * 0.15
    breakout_down = d.Close.iloc[-1] < support_line - atr * 0.15

    triangle_type = "Ei kolmiota"
    score = 0

    if high_slope < -slope_strength and low_slope > slope_strength:
        triangle_type = "Symmetrinen kolmio"
        if breakout_up:
            score = 24
            triangle_type += " + breakout ylös"
        elif breakout_down:
            score = -24
            triangle_type += " + breakdown alas"
        else:
            score = 4

    elif abs(high_slope) < flat_limit and low_slope > slope_strength:
        triangle_type = "Nouseva kolmio"
        if breakout_up:
            score = 30
            triangle_type += " + breakout ylös"
        else:
            score = 14

    elif high_slope < -slope_strength and abs(low_slope) < flat_limit:
        triangle_type = "Laskeva kolmio"
        if breakout_down:
            score = -30
            triangle_type += " + breakdown alas"
        else:
            score = -14

    lines = {
        "resistance_line": resistance_line,
        "support_line": support_line,
        "high_slope": high_slope,
        "low_slope": low_slope,
    }

    return triangle_type, score, lines


def smart_money_score(df):
    if len(df) < 40:
        return 0, []

    score = 0
    notes = []

    c = df.iloc[-1]
    p = df.iloc[-2]
    prior = df.iloc[-30:-1]

    recent_high = prior.High.max()
    recent_low = prior.Low.min()

    if c.Low < recent_low and c.Close > p.Close:
        score += 18
        notes.append("Liquidity sweep alhaalla → ostajat puolustivat")

    if c.High > recent_high and c.Close < p.Close:
        score -= 18
        notes.append("Liquidity sweep ylhäällä → myyjät puolustivat")

    if p.Close < recent_high and c.Close > recent_high:
        score += 16
        notes.append("Breakout yli likviditeetin")

    if p.Close > recent_low and c.Close < recent_low:
        score -= 16
        notes.append("Breakdown alle likviditeetin")

    return score, notes


def live_reaction(df):
    if len(df) < 30:
        return 0, "EI", []

    c = df.iloc[-1]
    prev = df.iloc[:-1]

    price = float(c.Close)
    body = abs(c.Close - c.Open)
    atr = max(float(df.ATR.iloc[-2]), price * 0.001)
    vol_ma = max(float(df.VOL_MA.iloc[-2]), 1e-9)

    green = c.Close > c.Open
    red = c.Close < c.Open

    score = 0
    notes = []

    if green:
        if body > atr * 0.22:
            score += 24
            notes.append("Live-vihreä kynttilä vahvistuu")
        if body > atr * 0.48:
            score += 18
            notes.append("Live-vihreä kynttilä erittäin vahva")
        if c.Close > c.EMA9:
            score += 10
            notes.append("Hinta EMA9 yläpuolella")
        if c.Close > c.EMA21:
            score += 10
            notes.append("Hinta EMA21 yläpuolella")
        if c.High >= prev.High.tail(8).max():
            score += 14
            notes.append("Uusi lyhyen aikavälin huippu / breakout")
        if c.Volume > vol_ma:
            score += 8
            notes.append("Volyymi tukee nousua")

    if red:
        if body > atr * 0.22:
            score -= 24
            notes.append("Live-punainen kynttilä vahvistuu")
        if body > atr * 0.48:
            score -= 18
            notes.append("Live-punainen kynttilä erittäin vahva")
        if c.Close < c.EMA9:
            score -= 10
            notes.append("Hinta EMA9 alapuolella")
        if c.Close < c.EMA21:
            score -= 10
            notes.append("Hinta EMA21 alapuolella")
        if c.Low <= prev.Low.tail(8).min():
            score -= 14
            notes.append("Uusi lyhyen aikavälin pohja / breakdown")
        if c.Volume > vol_ma:
            score -= 8
            notes.append("Volyymi tukee laskua")

    if score >= 30:
        return score, "NOPEA OSTA", notes
    if score <= -30:
        return score, "NOPEA MYY", notes

    return score, "EI", notes


# ============================================================
# LEARNING ENGINE
# ============================================================

def read_learning():
    try:
        with open(LEARNING_FILE, "r", encoding="utf-8") as f:
            history = json.load(f)
    except Exception:
        return []
    # A corrupt or hand-edited file must not crash save_learning_result
    # (which appends) or be mistaken for real history.
    return history if isinstance(history, list) else []


def write_learning(history):
    """Atomically persist learning history; return success for the UI."""
    try:
        atomic_write_json(LEARNING_FILE, history[-LEARNING_HISTORY_LIMIT:])
        return True
    except Exception:
        return False


def feature_signature(ai_temp):
    return {
        "bias": ai_temp.get("bias"),
        "structure": ai_temp.get("structure"),
        "triangle": ai_temp.get("triangle"),
        "direction": ai_temp.get("direction"),
    }


def learning_adjust(score, ai_temp):
    # Experimental and unvalidated (manual labels, no hold-out check);
    # learning_adjustment hard-caps the effect at
    # +/-LEARNING_MAX_ADJUSTMENT points. See radar_indicators.py.
    if not learning_on:
        return score, "Oppiminen (kokeellinen) pois päältä"

    history = read_learning()
    if not history:
        return score, "Ei vielä oppimishistoriaa (kokeellinen oppiminen)"

    sig = feature_signature(ai_temp)
    if sig.get("direction") not in ("OSTA", "MYY"):
        return score, "Oppiminen (kokeellinen): ei suuntaa, ei säätöä"
    adjustment, matches = learning_adjustment(history, sig)
    return score + adjustment, (
        f"Oppiminen (kokeellinen, validoimaton): {matches} osumaa, "
        f"säätö {adjustment:+d} (raja ±{LEARNING_MAX_ADJUSTMENT})"
    )


def save_learning_result(result, ai):
    history = read_learning()
    history.append({
        "time": now_local(),
        "symbol": selected_name,
        "result": result,
        "features": feature_signature(ai),
        "score": ai["score"],
        "level": ai["level"],
    })
    return write_learning(history)


# ============================================================
# AI ENGINE
# ============================================================

def ai_engine(df):
    # get_klines() filters out the still-open Binance candle. Therefore the
    # newest row is a completed observation and belongs in the analysis set.
    df = validate_ohlcv(df, interval=tf)
    if len(df) < 220:
        raise ValueError("Not enough validated closed candles for signal analysis.")
    live = df.iloc[-1]
    closed = df.copy()
    required_indicators = (
        live.EMA9, live.EMA21, live.EMA50, live.EMA100, live.RSI,
        live.MACD, live.MACD_SIGNAL, live.MACD_HIST, live.ATR, live.VOL_MA, live.VWAP,
    )
    if not np.isfinite(required_indicators).all() or live.ATR <= 0 or live.VOL_MA <= 0:
        raise ValueError("Latest closed candle does not have a complete, valid indicator set.")

    price = float(live.Close)
    score = 0
    notes = []

    bias, details = higher_tf_bias(symbol)
    signal_context_valid = signal_context_is_valid(bias, details)
    support, resistance, mid = support_resistance(closed)

    if bias == "VAHVA NOUSU":
        score += 18
        notes.append("Isompi aikaväli: vahva nousu")
    elif bias == "NOUSU":
        score += 12
        notes.append("Isompi aikaväli: nousu")
    elif bias == "VAHVA LASKU":
        score -= 18
        notes.append("Isompi aikaväli: vahva lasku")
    elif bias == "LASKU":
        score -= 12
        notes.append("Isompi aikaväli: lasku")
    else:
        notes.append("Isompi aikaväli epäselvä")

    structure, structure_score = market_structure(closed)
    score += structure_score
    notes.append(f"Market structure: {structure}")

    if price > live.EMA9 > live.EMA21:
        score += 14
        notes.append("Nopea EMA9/21 bullish")

    if price < live.EMA9 < live.EMA21:
        score -= 14
        notes.append("Nopea EMA9/21 bearish")

    if price > live.EMA50:
        score += 7
        notes.append("Hinta EMA50 yläpuolella")

    if price < live.EMA50:
        score -= 7
        notes.append("Hinta EMA50 alapuolella")

    if price > live.EMA100:
        score += 7
        notes.append("Hinta EMA100 yläpuolella")

    if price < live.EMA100:
        score -= 7
        notes.append("Hinta EMA100 alapuolella")

    if price > live.VWAP:
        score += 4
        notes.append("Hinta päiväankkuroidun VWAP:n yläpuolella")
    else:
        score -= 4
        notes.append("Hinta päiväankkuroidun VWAP:n alapuolella")

    if live.RSI < 30:
        score += 10
        notes.append(f"RSI {live.RSI:.1f}: ylimyyty")
    elif live.RSI > 70:
        score -= 10
        notes.append(f"RSI {live.RSI:.1f}: yliostettu")
    else:
        notes.append(f"RSI {live.RSI:.1f}: neutraali")

    if live.MACD > live.MACD_SIGNAL and live.MACD_HIST > 0:
        score += 9
        notes.append("MACD bullish")

    if live.MACD < live.MACD_SIGNAL and live.MACD_HIST < 0:
        score -= 9
        notes.append("MACD bearish")

    power_name, power_score, power_note = candle_power(df)
    score += power_score
    notes.append(f"Candle power: {power_name} — {power_note}")

    pattern_score, pattern_notes = candle_pattern_score(closed)
    score += pattern_score
    notes.extend(pattern_notes)

    triangle_name, triangle_score, triangle_lines = detect_triangle(closed)
    score += triangle_score
    notes.append(f"Kolmio: {triangle_name}")

    sm_score, sm_notes = smart_money_score(closed)
    score += sm_score
    notes.extend(sm_notes)

    live_score, alert, live_notes = live_reaction(df)
    score += live_score
    notes.extend(live_notes)

    no_trade = range_filter(closed)

    direction_temp = "ODOTA"
    if score > 0:
        direction_temp = "OSTA"
    elif score < 0:
        direction_temp = "MYY"

    ai_temp = {
        "bias": bias,
        "structure": structure,
        "triangle": triangle_name,
        "direction": direction_temp,
    }

    score, learn_note = learning_adjust(int(score), ai_temp)
    notes.append(learn_note)

    if no_trade:
        # The range filter applies even when a fast-reaction alert fires.
        score *= 0.6
        notes.append("Sivuttaismarkkina: signaalia leikataan")

    final = int(max(-100, min(100, score)))

    if not signal_context_valid:
        final = 0
        level = "ODOTA"
        if set(details) != {"5m", "15m", "1h", "4h"} or any(value == "?" for value in details.values()):
            notes.append("Signaali estetty: vähintään yhden korkeamman aikavälin markkinadata tai indikaattorit eivät ole kelvollisia.")
        else:
            notes.append("Markkinasuunta on epäselvä. Päätös pidetään ODOTA-tilassa.")
    elif alert == "NOPEA OSTA" and final >= 38 and not no_trade and "LASKU" not in bias:
        # A fast-reaction alert may only confirm a signal the score,
        # higher-timeframe bias and range filter already support. It
        # must not floor a weak/negative score to an actionable level.
        level = "⚡ NOPEA OSTA"
    elif alert == "NOPEA MYY" and final <= -38 and not no_trade and "NOUSU" not in bias:
        level = "⚡ NOPEA MYY"
    elif final >= 65:
        level = "VAHVA OSTA"
    elif final >= 38:
        level = "OSTA"
    elif final >= 18:
        level = "TARKKAILU OSTA"
    elif final <= -65:
        level = "VAHVA MYY"
    elif final <= -38:
        level = "MYY"
    elif final <= -18:
        level = "TARKKAILU MYY"
    else:
        level = "ODOTA"

    if signal_context_valid and no_trade and abs(final) < 18:
        level = "EI TREIDIÄ"

    # Uncalibrated heuristic derived from |score| only. It is NOT a
    # measured success probability and must be labelled as such in the UI.
    confidence = int(min(95, max(45, 50 + abs(final) * 0.45)))
    notes.append("Varmuusprosentti on kalibroimaton heuristiikka, ei onnistumistodennäköisyys.")

    atr = max(float(live.ATR), price * 0.001)

    if "OSTA" in level:
        stop = price - atr * 1.25
        target = price + atr * 2.2
        direction = "OSTA"
    elif "MYY" in level:
        stop = price + atr * 1.25
        target = price - atr * 2.2
        direction = "MYY"
    else:
        stop = None
        target = None
        direction = "ODOTA"

    # Extreme ATR must not produce a non-positive stop/target price.
    if stop is not None and (stop <= 0 or target <= 0):
        stop = None
        target = None
        direction = "ODOTA"
        level = "ODOTA"
        notes.append("Stop/tavoite hylätty: ATR on liian suuri hintaan nähden.")

    rr = None
    if stop is not None and target is not None:
        rr = abs(target - price) / abs(price - stop)

    return {
        "level": level,
        "score": final,
        "confidence": confidence,
        "price": price,
        "support": support,
        "resistance": resistance,
        "mid": mid,
        "bias": bias,
        "details": details,
        "notes": notes[:28],
        "stop": stop,
        "target": target,
        "rr": rr,
        "direction": direction,
        "structure": structure,
        "triangle": triangle_name,
        "triangle_lines": triangle_lines,
        "power": power_name,
    }


# ============================================================
# UI
# ============================================================

def signal_box(ai):
    level = ai["level"]
    conf = ai["confidence"]

    if "OSTA" in level and "TARKKAILU" not in level:
        cls = "buy"
    elif "MYY" in level and "TARKKAILU" not in level:
        cls = "sell"
    elif "TARKKAILU OSTA" in level:
        cls = "watchbuy"
    elif "TARKKAILU MYY" in level:
        cls = "watchsell"
    elif "EI TREIDIÄ" in level:
        cls = "notrade"
    else:
        cls = "wait"

    st.markdown(
        f'<div class="signal {cls}">{level}<br>{conf}%'
        '<div style="font-size:13px;font-weight:600;">'
        "varmuusarvio — kalibroimaton, ei todennäköisyys</div></div>",
        unsafe_allow_html=True,
    )


def draw_chart(df, ai):
    d = df.tail(candles)

    fig = go.Figure()

    fig.add_trace(go.Candlestick(
        x=d.index,
        open=d.Open,
        high=d.High,
        low=d.Low,
        close=d.Close,
        name="Kynttilät",
        increasing_line_color="#00ff66",
        decreasing_line_color="#ff3344",
        increasing_fillcolor="#00ff66",
        decreasing_fillcolor="#ff3344",
        whiskerwidth=0.7,
    ))

    if show_fast:
        fig.add_trace(go.Scatter(x=d.index, y=d.EMA9, name="EMA9", mode="lines", line=dict(color="#38bdf8", width=1.5)))
        fig.add_trace(go.Scatter(x=d.index, y=d.EMA21, name="EMA21", mode="lines", line=dict(color="#fb7185", width=1.5)))

    if show_slow:
        fig.add_trace(go.Scatter(x=d.index, y=d.EMA50, name="EMA50", mode="lines", line=dict(color="#facc15", width=2.3)))
        fig.add_trace(go.Scatter(x=d.index, y=d.EMA100, name="EMA100", mode="lines", line=dict(color="#c084fc", width=2.3)))

    if show_vwap:
        fig.add_trace(go.Scatter(x=d.index, y=d.VWAP, name="VWAP", mode="lines", line=dict(color="#22d3ee", width=2)))

    if show_levels:
        fig.add_hline(y=ai["support"], line_dash="dot", line_color="#22c55e")
        fig.add_hline(y=ai["resistance"], line_dash="dot", line_color="#ef4444")
        fig.add_hline(y=ai["mid"], line_dash="dot", line_color="#64748b")

    fig.add_hline(y=ai["price"], line_dash="dash", line_color="#facc15")

    if ai["stop"] is not None and ai["target"] is not None:
        fig.add_hline(y=ai["stop"], line_dash="dash", line_color="#ef4444")
        fig.add_hline(y=ai["target"], line_dash="dash", line_color="#22c55e")

    if show_patterns and ai["triangle_lines"]:
        x0 = d.index[0]
        x1 = d.index[-1]
        fig.add_hline(y=ai["triangle_lines"]["resistance_line"], line_dash="dash", line_color="#ef4444")
        fig.add_hline(y=ai["triangle_lines"]["support_line"], line_dash="dash", line_color="#22c55e")

    fig.update_layout(
        title=f"{selected_name} — Rahasampo Radar V26 PRO",
        height=780,
        template="plotly_dark",
        paper_bgcolor="#070d1c",
        plot_bgcolor="#070d1c",
        margin=dict(l=8, r=8, t=48, b=8),
        xaxis_rangeslider_visible=False,
        legend=dict(orientation="h", y=1.04, x=0),
        uirevision=f"v26_{symbol}_{tf}",
    )

    fig.update_xaxes(rangeslider_visible=False)

    st.plotly_chart(
        fig,
        use_container_width=True,
        config={"scrollZoom": True, "responsive": True},
    )


def remember(ai):
    if ai["level"] in ["ODOTA", "EI TREIDIÄ"]:
        return

    item = {
        "Aika": now_local(),
        "Kohde": selected_name,
        "Signaali": ai["level"],
        "Hinta": round(ai["price"], 4),
        "Score": ai["score"],
        "Varmuus % (kalibroimaton)": ai["confidence"],
        "Pattern": ai["triangle"],
        "Structure": ai["structure"],
    }

    if st.session_state.memory and st.session_state.memory[-1]["Signaali"] == item["Signaali"]:
        return

    st.session_state.memory.append(item)
    st.session_state.memory = st.session_state.memory[-60:]


def run_app():
    raw, source = load_data()
    if raw.empty:
        st.title("💰 Rahasampo Radar V26 PRO")
        st.error("Reaaliaikaista markkinadataa ei saatu. Signaaleja ei lasketa eikä vanhaa tai keksittyä dataa käytetä.")
        if st.session_state.last_error:
            st.caption(f"Datayhteyden virhe: {st.session_state.last_error}")
        st.stop()
    try:
        df = add_indicators(raw)
        ai = ai_engine(df)
    except Exception as e:
        st.title("💰 Rahasampo Radar V26 PRO")
        st.error("Markkinadata tai indikaattorit eivät läpäisseet validointia. Signaalia ei muodosteta.")
        st.caption(f"Validointivirhe: {e}")
        st.stop()
    remember(ai)

    st.title("💰 Rahasampo Radar V26 PRO")

    signal_box(ai)

    c1, c2, c3, c4, c5 = st.columns(5)
    c1.metric("Hinta", f"{ai['price']:,.4f}")
    c2.metric("Score", f"{ai['score']} / 100")
    c3.metric("Trend", ai["bias"])
    c4.metric("Candle", ai["power"])
    c5.metric("Päivitetty", now_local())

    st.caption(f"{source} | TF: {tf} | Live {refresh}s | Suomen aika")

    if st.session_state.last_error:
        st.warning(f"Datavaroitus: {st.session_state.last_error}")

    draw_chart(df, ai)

    a, b, c, d = st.columns(4)

    with a:
        st.markdown('<div class="card">', unsafe_allow_html=True)
        st.subheader("🎯 Entry / Stop / Target")
        st.write(f"Nykyhinta: **{ai['price']:,.4f}**")
        st.write(f"Support: **{ai['support']:,.4f}**")
        st.write(f"Resistance: **{ai['resistance']:,.4f}**")
        if ai["stop"] is not None:
            st.write(f"Stop: **{ai['stop']:,.4f}**")
            st.write(f"Target: **{ai['target']:,.4f}**")
            st.write(f"RR: **1:{ai['rr']:.2f}**")
        else:
            st.write("Ei vielä selkeää entryä.")
        st.markdown("</div>", unsafe_allow_html=True)

    with b:
        st.markdown('<div class="card">', unsafe_allow_html=True)
        st.subheader("📊 Moniaikaväli")
        for k, v in ai["details"].items():
            st.write(f"{k}: **{v}**")
        st.write(f"Iso suunta: **{ai['bias']}**")
        st.markdown("</div>", unsafe_allow_html=True)

    with c:
        st.markdown('<div class="card">', unsafe_allow_html=True)
        st.subheader("📐 Kuviot")
        st.write(f"Kolmio: **{ai['triangle']}**")
        st.write(f"Rakenne: **{ai['structure']}**")
        st.write(f"Candle power: **{ai['power']}**")
        st.markdown("</div>", unsafe_allow_html=True)

    with d:
        st.markdown('<div class="card">', unsafe_allow_html=True)
        st.subheader("🧠 Opeta AI:ta (kokeellinen)")
        st.write("Kun signaali oli hyvä tai huono, tallenna tulos. "
                 "Oppiminen on validoimatonta ja sen score-vaikutus on rajattu "
                 f"välille ±{LEARNING_MAX_ADJUSTMENT} pistettä.")
        colw, coll = st.columns(2)
        with colw:
            if st.button("✅ Tämä onnistui", use_container_width=True):
                if save_learning_result("win", ai):
                    st.success("Tallennettu voitolliseksi malliksi.")
                else:
                    st.error("Tallennus epäonnistui — oppimishistoriaa ei kirjoitettu.")
        with coll:
            if st.button("❌ Tämä epäonnistui", use_container_width=True):
                if save_learning_result("loss", ai):
                    st.error("Tallennettu virheeksi.")
                else:
                    st.error("Tallennus epäonnistui — oppimishistoriaa ei kirjoitettu.")
        st.markdown("</div>", unsafe_allow_html=True)

    with st.expander("🧠 Miksi AI sanoo näin?"):
        for n in ai["notes"]:
            st.write("• " + n)

    with st.expander("🧠 AI-muisti / signaalit"):
        if st.session_state.memory:
            st.dataframe(pd.DataFrame(st.session_state.memory), use_container_width=True, hide_index=True)
        else:
            st.info("Ei vielä signaaleja.")

    with st.expander("📚 Oppimishistoria"):
        hist = read_learning()
        if hist:
            st.dataframe(pd.DataFrame(hist), use_container_width=True)
        else:
            st.info("Ei vielä tallennettua oppimishistoriaa.")

    st.warning("Opetustyökalu. Ei tee oikeita kauppoja eikä ole sijoitusneuvo.")


run_app()

if live_on:
    time.sleep(refresh)
    st.rerun()
