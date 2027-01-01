-- Migration 0110: Partial index on deliveries(session_id, input_id) for rows carrying
-- reviewComments or quoteRefs so enrichDeviceEvents() durable fallback avoids scanning
-- ordinary deliveries.
CREATE INDEX IF NOT EXISTS deliveries_session_input_annotations_idx
  ON deliveries (session_id, input_id)
  WHERE payload IS NOT NULL AND (payload ? 'reviewComments' OR payload ? 'quoteRefs');
