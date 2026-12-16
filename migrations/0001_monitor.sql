CREATE TABLE IF NOT EXISTS monitor_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  checked_at TEXT NOT NULL,
  overall_status TEXT NOT NULL CHECK (overall_status IN ('healthy', 'degraded', 'critical')),
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_monitor_runs_checked_at
  ON monitor_runs (checked_at DESC);
