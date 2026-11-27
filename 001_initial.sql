-- Pinoyflux Online Supabase PostgreSQL Schema (Migration 001)
-- Run this SQL in the Supabase SQL Editor before enabling online sync.
-- Matches local SQLite tables for idempotent offline-to-online synchronization.

CREATE TABLE IF NOT EXISTS public.devices (
  device_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  firmware_version TEXT,
  esp_status TEXT NOT NULL DEFAULT 'offline',
  mcu_power_state TEXT NOT NULL DEFAULT 'unknown',
  requested_mode TEXT NOT NULL DEFAULT 'AUTO',
  confirmed_mode TEXT NOT NULL DEFAULT 'UNKNOWN',
  requested_fan_mode TEXT,
  confirmed_fan_mode TEXT NOT NULL DEFAULT 'UNKNOWN',
  last_heartbeat_at TIMESTAMPTZ,
  last_reading_at TIMESTAMPTZ,
  last_state_change_at TIMESTAMPTZ,
  last_boot_id TEXT,
  last_sequence INTEGER,
  source_type TEXT NOT NULL DEFAULT 'hardware',
  ap_config_json JSONB,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.sensor_readings (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('hardware', 'test')),
  record_kind TEXT NOT NULL DEFAULT 'live' CHECK (record_kind IN ('live', 'periodic', 'buffered', 'sensor_check')),
  boot_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  captured_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  pm25 DOUBLE PRECISION,
  temperature DOUBLE PRECISION,
  humidity DOUBLE PRECISION,
  gas_model TEXT NOT NULL,
  gas_unit TEXT NOT NULL,
  gas_value DOUBLE PRECISION,
  fan_mode TEXT NOT NULL,
  system_mode TEXT NOT NULL DEFAULT 'AUTO',
  synced_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (device_id, boot_id, sequence)
);
CREATE INDEX IF NOT EXISTS idx_pg_readings_device_source_time ON public.sensor_readings (device_id, source, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_pg_readings_kind_source_time ON public.sensor_readings (record_kind, source, captured_at DESC);

CREATE TABLE IF NOT EXISTS public.system_mode_history (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('hardware', 'test')),
  previous_mode TEXT NOT NULL,
  requested_mode TEXT NOT NULL,
  confirmed_mode TEXT,
  status TEXT NOT NULL,
  command_id TEXT,
  requested_by TEXT,
  requested_at TIMESTAMPTZ NOT NULL,
  confirmed_at TIMESTAMPTZ,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS public.hardware_commands (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  command_type TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL,
  requested_by TEXT,
  target_source TEXT NOT NULL DEFAULT 'hardware',
  created_at TIMESTAMPTZ NOT NULL,
  dispatched_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ NOT NULL,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS public.command_acknowledgments (
  id TEXT PRIMARY KEY,
  command_id TEXT NOT NULL REFERENCES public.hardware_commands(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  reported_mode TEXT,
  reported_fan_mode TEXT,
  reported_mcu_state TEXT,
  message TEXT,
  result_json JSONB,
  acknowledged_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS public.sleep_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('hardware', 'test')),
  status TEXT NOT NULL,
  sleep_command_id TEXT,
  wake_command_id TEXT,
  sleep_started_at TIMESTAMPTZ NOT NULL,
  wake_at TIMESTAMPTZ,
  duration_seconds INTEGER,
  last_known_pm25 DOUBLE PRECISION,
  last_known_gas DOUBLE PRECISION,
  last_known_temp DOUBLE PRECISION,
  last_known_humidity DOUBLE PRECISION,
  notes TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pg_sleep_device_start ON public.sleep_sessions (device_id, source, sleep_started_at DESC);

CREATE TABLE IF NOT EXISTS public.testing_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('hardware', 'test')),
  title TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  ended_at TIMESTAMPTZ,
  status TEXT NOT NULL,
  log_interval_seconds INTEGER NOT NULL DEFAULT 180,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  expected_logs INTEGER NOT NULL DEFAULT 0,
  actual_logs INTEGER NOT NULL DEFAULT 0,
  missing_intervals INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  created_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.environmental_thresholds (
  metric TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  unit TEXT NOT NULL,
  warning_min DOUBLE PRECISION,
  warning_max DOUBLE PRECISION,
  critical_min DOUBLE PRECISION,
  critical_max DOUBLE PRECISION,
  hysteresis DOUBLE PRECISION NOT NULL DEFAULT 0,
  cooldown_seconds INTEGER NOT NULL DEFAULT 180,
  provisional BOOLEAN NOT NULL DEFAULT TRUE,
  recommendation_warning TEXT NOT NULL,
  recommendation_critical TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by TEXT
);

CREATE TABLE IF NOT EXISTS public.alerts (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('hardware', 'test')),
  metric TEXT NOT NULL,
  category TEXT NOT NULL,
  severity TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  recommendation TEXT,
  measured_value DOUBLE PRECISION,
  threshold_value DOUBLE PRECISION,
  unit TEXT,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  started_at TIMESTAMPTZ NOT NULL,
  last_triggered_at TIMESTAMPTZ NOT NULL,
  acknowledged_at TIMESTAMPTZ,
  acknowledged_by TEXT,
  resolved_at TIMESTAMPTZ,
  resolved_by TEXT,
  duration_seconds INTEGER
);

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  role TEXT,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  details_json JSONB,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

-- Enable Row Level Security (RLS) so public anon keys cannot directly mutate tables.
-- The Pinoyflux Node.js backend uses SUPABASE_SERVICE_ROLE_KEY server-side only.
ALTER TABLE public.devices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sensor_readings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_mode_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hardware_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.command_acknowledgments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sleep_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.testing_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.environmental_thresholds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
