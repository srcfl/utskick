-- Double opt-in: a sign-up from a form waits here until the owner of the address confirms it by mail
-- (src/confirm.ts). A row is on no list and gets no other mail. It holds the address in plain text,
-- since the confirmation goes there, and is deleted when it is confirmed or two days old.
CREATE TABLE signups (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL,
  email_hash TEXT NOT NULL,
  list TEXT NOT NULL,
  first_name TEXT,
  country TEXT,
  consent TEXT NOT NULL,
  source TEXT NOT NULL,
  requested_at TEXT NOT NULL,
  token_hash TEXT UNIQUE,        -- SHA-256 of the token in the mail's link; NULL until the mail goes out
  UNIQUE (email_hash, list)
);
