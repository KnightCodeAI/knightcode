-- Every bot uses the account's connected apps unless the owner switches one off for it. Bots made before that get the
-- apps their account has connected now, added to the ones they already had.
UPDATE bot_settings AS s
SET value = jsonb_set(
	s.value,
	'{appIds}',
	(
		SELECT COALESCE(jsonb_agg(DISTINCT ids.id), '[]'::jsonb)
		FROM (
			SELECT jsonb_array_elements_text(COALESCE(s.value -> 'appIds', '[]'::jsonb)) AS id
			UNION
			SELECT c.key
			FROM account_docs AS d, jsonb_each(d.value) AS c(key, conn)
			WHERE d.account_id = s.account_id AND d.key = 'connections' AND c.conn ->> 'status' = 'connected'
		) AS ids
	)
)
WHERE EXISTS (SELECT 1 FROM account_docs AS d WHERE d.account_id = s.account_id AND d.key = 'connections');
