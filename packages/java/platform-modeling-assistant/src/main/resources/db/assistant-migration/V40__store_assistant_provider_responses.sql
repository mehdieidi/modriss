ALTER TABLE assistant_provider_calls
    ADD COLUMN IF NOT EXISTS response text;
