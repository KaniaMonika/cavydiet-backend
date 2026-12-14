-- Run this once against the CavyDiet database before deploying the password reset routes.
-- Reset codes are stored separately from email verification codes.

CREATE TABLE IF NOT EXISTS password_reset_codes (
  email VARCHAR(255) NOT NULL,
  code_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NOT NULL,
  expires_at DATETIME NOT NULL,
  PRIMARY KEY (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
