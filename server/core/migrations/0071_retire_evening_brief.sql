-- Retire the redundant evening_brief schedule; daily_digest is the sole evening journal & summary.
UPDATE proactivity_settings
   SET briefs = briefs - 'evening'
 WHERE briefs ? 'evening';
