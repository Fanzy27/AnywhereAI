-- Per-window monitor sessions ("worker sessions"): every extraction window is processed in its own isolated
-- monitor-bot conversation, linked back to the window here. Finished windows are archived by the worker sweep,
-- which only flips `session_archived` once the device confirmed the archive (an offline device leaves it for retry).
ALTER TABLE source_windows ADD COLUMN session_id TEXT;
ALTER TABLE source_windows ADD COLUMN session_archived BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX source_windows_session ON source_windows(session_id);
