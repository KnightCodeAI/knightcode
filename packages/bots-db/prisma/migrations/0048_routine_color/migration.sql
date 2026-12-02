-- Each routine's colour on the calendar. Routines made before it get the palette in the order they were made, per
-- account, so each has its own while the fourteen colours last; a new routine takes the account's least-used colour.
ALTER TABLE routines ADD COLUMN color text;

UPDATE routines
SET color = (ARRAY['blue', 'orange', 'violet', 'green', 'pink', 'teal', 'yellow', 'red', 'indigo', 'lime', 'magenta', 'sky', 'brown', 'slate'])[((ordered.position - 1) % 14) + 1]
FROM (SELECT id, row_number() OVER (PARTITION BY account_id ORDER BY created_at, id) AS position FROM routines) AS ordered
WHERE routines.id = ordered.id;
