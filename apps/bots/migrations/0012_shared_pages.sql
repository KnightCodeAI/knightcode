-- Pages shared by link: anyone holding the token can view that page, with no sign-in. Turning sharing off deletes the
-- row, so the link stops working.
CREATE TABLE shared_pages (
  token TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX shared_pages_page ON shared_pages (account_id, page_id);
