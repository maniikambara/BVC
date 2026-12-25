-- Profile pictures. Works on MySQL 8.0+ and MariaDB 10.5+. Run once, after 002_email_rooms_admin.sql.

-- A short fingerprint of the picture. NULL means the account has none. It changes with every new
-- picture, so web pages can cache a picture for a year and still show the new one at once.
ALTER TABLE users
  ADD COLUMN avatar_version CHAR(16) CHARACTER SET ascii NULL AFTER display_name;

-- The picture itself, kept apart so that listing accounts never reads it. The server stores a
-- re-encoded 256x256 PNG, never the uploaded file.
CREATE TABLE IF NOT EXISTS user_avatars (
  user_id  BIGINT UNSIGNED NOT NULL,
  image    MEDIUMBLOB      NOT NULL,
  PRIMARY KEY (user_id),
  CONSTRAINT fk_avatars_user FOREIGN KEY (user_id)
    REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
