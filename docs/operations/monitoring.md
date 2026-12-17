# Rahasampo Radar — read-only monitoring

**Status: implementation in PR #58; not active in production until the PR is merged and the Cloudflare Worker is deployed.**

## Purpose

This service checks the health and freshness of the existing analysis pipeline. It is not a trading bot and it does not produce BUY/SELL instructions.

Every 15 minutes, the Cloudflare Worker checks:

- Binance Spot public REST data for BTCUSDT, ETHUSDT, SOLUSDT, BNBUSDT, XRPUSDT and DOGEUSDT.
- A valid bid/ask snapshot and spread against the existing 0.15% maximum.
- The latest closed 1-hour candle, including OHLCV validity and freshness.
- The production Vercel market-data API.
- Latest GitHub Actions runs on `main`: engine tests, two-hour paper collection, hourly forward evaluation and daily historical archive.
- Freshness of `paper-data/data/paper-state.json` and `paper-data/forward-test/summary.json`.

A failed or missing check is recorded as degraded or critical. The monitor never changes strategy thresholds or overrides the dashboard's existing data guards.

## Runtime and storage

- Cloudflare Worker: existing `ai-trading-pro` Worker.
- Schedule: `*/15 * * * *` (UTC).
- Database: Cloudflare D1 `rahasampo-monitor`, EU jurisdiction, primary region EEUR.
- Table: `monitor_runs`, one compact JSON report per run.
- Retention: reports older than 180 days are deleted automatically after each successful run; an indexed timestamp keeps cleanup bounded.
- Read endpoint: `GET /api/monitor`.
- Other methods to this endpoint return HTTP 405.
- Responses are `no-store`; no private exchange keys, account balances or user secrets are collected.

The D1 database and initial schema have been provisioned in the Cloudflare account. The Worker binding and Cron Trigger are defined in `wrangler.toml`, but the schedule will not become active until this PR is deployed to the production Worker. A successful PR preview alone does not activate the production Cron Trigger.

## Status meanings

- `healthy`: all six Binance snapshots and the Vercel market API are valid; monitored workflows and paper/forward data are fresh; no spread warning exists.
- `degraded`: market API is reachable, but a workflow is failing/incomplete, paper/forward reports are stale, or one or more spreads exceed 0.15%.
- `critical`: one or more Binance symbol snapshots are invalid/unavailable, or the Vercel market API cannot be validated.
- Individual checks retain their own status and error detail so a single overall label does not hide the cause.

Freshness gates:
- REST quote snapshot: at most 30 seconds old at collection time.
- Last trade timestamp from Binance public `/api/v3/trades?limit=1`: at most 60 seconds old. The 24-hour ticker `closeTime` is not used as a last-trade timestamp because it represents the rolling-window end.
- Latest closed 1h candle: at most 2 hours old.
- Last successful paper cycle: at most 3 hours old.
- Forward evaluation report: at most 2 hours old.

The latest trade timestamp is read from the separate public `/api/v3/trades?limit=1` response. The 24-hour ticker's `closeTime` is not a last-trade timestamp and is deliberately ignored for trade-age validation. Quote freshness is measured from the local time at which the REST response was received. The monitor does not claim that REST bookTicker exposes an exchange-side event timestamp.

## Cost and plan limits

The design uses one D1 database and one 15-minute Cron Trigger. At 96 scheduled runs/day, the monitor performs approximately 96 D1 inserts/day plus at most about 96 old-row deletions/day once the 180-day retention window is full. This remains well below Cloudflare D1 Free's published 100,000 rows-written/day allowance. D1 Free also publishes 5 million rows-read/day and 5 GB total account storage. Cloudflare Workers Free publishes 100,000 requests/day; this schedule is a small fraction of that allowance.

Cloudflare documents a 10 ms CPU limit per Cron Trigger invocation on Workers Free. The first deployed runs must be observed to confirm that JSON parsing and checks stay under this limit. If they do not, optimize or reduce check frequency; do not silently upgrade the account to a paid plan.

Official references:
- https://developers.cloudflare.com/d1/platform/pricing/
- https://developers.cloudflare.com/d1/platform/limits/
- https://developers.cloudflare.com/workers/platform/pricing/
- https://developers.cloudflare.com/workers/platform/limits/
- https://developers.cloudflare.com/workers/configuration/cron-triggers/

## ChatGPT oversight boundary

This monitor provides a machine-readable report that ChatGPT can inspect when asked. It does **not** make this ChatGPT conversation run in the background or send proactive messages.

No OpenAI API call is included. Continuous AI-generated commentary would require a separately configured OpenAI API key stored as a Cloudflare Worker secret, and API usage would be billed separately from a ChatGPT subscription. That optional layer should be added only after the deterministic monitor has run reliably and the user explicitly configures the API credential.

## Current known blockers (2026-12-16)

- GitHub Actions jobs fail before runner assignment, even with a minimal `ubuntu-24.04` probe. This is an account/repository runner-dispatch issue, not an observed test assertion failure.
- The latest stored paper state and forward report are from 2026-12-06. The monitor should therefore report stale paper/forward data until the scheduled collection workflows run successfully again.
- The full Node.js and Python suites passed in the Vercel build for the earlier PR #58 application commit `a0ac3268abf05c9dc908194120377f137b1bb6f4`. The new monitor module and its tests have been added after that validated commit; their test result is pending because Vercel's daily deployment API limit has been reached and GitHub Actions cannot allocate a runner.

## Safety guarantees

- Public Binance Spot market data only.
- GET requests only to the exchange and existing Vercel market API.
- No exchange API keys or secrets.
- No order submission, leverage, shorting, or automatic position management.
- No modification of BUY/WAIT/SELL thresholds.
- Monitor errors never create or authorize a trading signal.
