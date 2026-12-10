-- Run this once against the existing CavyDiet database before deploying
-- the backend changes. Existing accounts are marked as verified so current
-- users can continue to sign in without an activation step.

ALTER TABLE users
  ADD COLUMN email_verified_at DATETIME NULL DEFAULT NULL;

UPDATE users
SET email_verified_at = UTC_TIMESTAMP()
WHERE email_verified_at IS NULL;

CREATE TABLE email_verification_codes (
  email VARCHAR(255) NOT NULL,
  code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
