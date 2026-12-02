-- Why a routine run failed when the bot said its task could not be done (my_routines, action failed); the run
-- history shows it beside the run. Null for a run that failed without words (the model failed, the run broke).
ALTER TABLE routine_runs ADD COLUMN fail_reason text;
