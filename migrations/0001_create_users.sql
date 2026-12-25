CREATE TABLE IF NOT EXISTS users (
  uuid TEXT PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  date_added TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO users (uuid, first_name, last_name, email, role)
VALUES (
  'f47ac10b-58cc-4372-a567-0e02b2c3d479',
  'Frank',
  'Taylor',
  'frank@franktaylor.io',
  'Super Admin'
);
