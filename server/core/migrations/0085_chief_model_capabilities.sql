-- Per-model input modality capability declarations (e.g. text / image) for custom gateways
-- whose `/v1/models` responses omit vision or multimodal metadata.
ALTER TABLE chief_model_config
  ADD COLUMN IF NOT EXISTS model_capabilities JSONB NOT NULL DEFAULT '{}'::jsonb;
