-- The suggestion card left the protocol with automatic preparation (0027), but host entries written before kept it.
-- A view holding one fails the client's frame check, so the whole chat showed empty. They are dropped; their
-- suggestions were dropped in 0027.
DELETE FROM host_entries WHERE entry->>'kind' = 'card' AND entry->'card'->>'type' = 'suggestion';

-- The stored deliveries replay the old view on every subscribe. A bot with none stored writes a fresh view when it is
-- opened, so an affected bot's frames go, and its next view is built from the entries above.
DELETE FROM bot_frames WHERE bot_id IN (SELECT DISTINCT bot_id FROM bot_frames WHERE frame LIKE '%"type":"suggestion"%');
