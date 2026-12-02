-- The delivery id a webhook's sender named a run's event with: a retry of the same delivery finds it and runs nothing.
ALTER TABLE routine_runs ADD COLUMN delivery text;
CREATE UNIQUE INDEX routine_runs_delivery ON routine_runs (routine_id, delivery) WHERE delivery IS NOT NULL;
