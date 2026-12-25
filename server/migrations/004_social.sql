-- Friends, direct messages, saved room chat, attachments and notifications.
-- Works on MySQL 8.0+ and MariaDB 10.5+. Run once, after 003_profile.sql.

-- Accounts --------------------------------------------------------------------
ALTER TABLE users
  -- Lets friends find an account without knowing its email. The server fills it in.
  ADD COLUMN friend_code CHAR(10) CHARACTER SET ascii COLLATE ascii_general_ci NULL AFTER avatar_version,
  ADD COLUMN bio         VARCHAR(190) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT '' AFTER friend_code,
  ADD COLUMN accent      VARCHAR(8)   CHARACTER SET ascii NOT NULL DEFAULT '' AFTER bio,
  -- What the person chose: online, idle, busy, dnd or invisible.
  ADD COLUMN status      VARCHAR(9)   CHARACTER SET ascii NOT NULL DEFAULT 'online' AFTER accent,
  ADD UNIQUE KEY uq_users_friend_code (friend_code);

-- Who may share a screen in the room: everyone in it, or only admins.
ALTER TABLE rooms
  ADD COLUMN admin_screens TINYINT(1) NOT NULL DEFAULT 0 AFTER name;

-- Friends ---------------------------------------------------------------------
-- One row per pair, with the lower account id first. accepted_at is NULL while it is a request.
CREATE TABLE IF NOT EXISTS friendships (
  user_lo       BIGINT UNSIGNED NOT NULL,
  user_hi       BIGINT UNSIGNED NOT NULL,
  requested_by  BIGINT UNSIGNED NOT NULL,
  created_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  accepted_at   DATETIME(3)     NULL,
  -- Whether each side pinned the other.
  pinned_by_lo  TINYINT(1)      NOT NULL DEFAULT 0,
  pinned_by_hi  TINYINT(1)      NOT NULL DEFAULT 0,
  PRIMARY KEY (user_lo, user_hi),
  KEY idx_friendships_hi (user_hi),
  CONSTRAINT fk_friendships_lo FOREIGN KEY (user_lo) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_friendships_hi FOREIGN KEY (user_hi) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS blocks (
  blocker_id  BIGINT UNSIGNED NOT NULL,
  blocked_id  BIGINT UNSIGNED NOT NULL,
  created_at  DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (blocker_id, blocked_id),
  KEY idx_blocks_blocked (blocked_id),
  CONSTRAINT fk_blocks_blocker FOREIGN KEY (blocker_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_blocks_blocked FOREIGN KEY (blocked_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Chat ------------------------------------------------------------------------
-- A file belongs to one conversation: a room, or a pair of accounts (lower id first).
CREATE TABLE IF NOT EXISTS files (
  id          CHAR(32) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL, -- random lower-case hex, so it can't be guessed
  owner_id    BIGINT UNSIGNED NOT NULL,
  room_id     BIGINT UNSIGNED NULL,
  user_lo     BIGINT UNSIGNED NULL,
  user_hi     BIGINT UNSIGNED NULL,
  name        VARCHAR(120) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  kind        VARCHAR(5)   CHARACTER SET ascii NOT NULL, -- jpeg, png, gif or file
  size        INT UNSIGNED NOT NULL,
  width       INT UNSIGNED NOT NULL DEFAULT 0,
  height      INT UNSIGNED NOT NULL DEFAULT 0,
  data        MEDIUMBLOB   NOT NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_files_owner (owner_id, created_at),
  CONSTRAINT fk_files_owner FOREIGN KEY (owner_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_files_room  FOREIGN KEY (room_id)  REFERENCES rooms (id) ON DELETE CASCADE,
  CONSTRAINT fk_files_lo    FOREIGN KEY (user_lo)  REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_files_hi    FOREIGN KEY (user_hi)  REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS messages (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  room_id     BIGINT UNSIGNED NULL,
  user_lo     BIGINT UNSIGNED NULL,
  user_hi     BIGINT UNSIGNED NULL,
  sender_id   BIGINT UNSIGNED NOT NULL,
  body        TEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
  reply_to    BIGINT UNSIGNED NULL,
  file_id     CHAR(32) CHARACTER SET ascii COLLATE ascii_general_ci NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  edited_at   DATETIME(3) NULL,
  -- The row stays so replies still make sense. The text and the file are gone.
  deleted_at  DATETIME(3) NULL,
  PRIMARY KEY (id),
  KEY idx_messages_room (room_id, id),
  KEY idx_messages_pair (user_lo, user_hi, id),
  KEY idx_messages_hi (user_hi, id),
  CONSTRAINT fk_messages_room   FOREIGN KEY (room_id)   REFERENCES rooms (id) ON DELETE CASCADE,
  CONSTRAINT fk_messages_lo     FOREIGN KEY (user_lo)   REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_messages_hi     FOREIGN KEY (user_hi)   REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_messages_sender FOREIGN KEY (sender_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_messages_reply  FOREIGN KEY (reply_to)  REFERENCES messages (id) ON DELETE SET NULL,
  CONSTRAINT fk_messages_file   FOREIGN KEY (file_id)   REFERENCES files (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- The newest message each person has seen, per room or per other person. The unused id is 0.
CREATE TABLE IF NOT EXISTS read_marks (
  user_id    BIGINT UNSIGNED NOT NULL,
  room_id    BIGINT UNSIGNED NOT NULL DEFAULT 0,
  peer_id    BIGINT UNSIGNED NOT NULL DEFAULT 0,
  last_read  BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (user_id, room_id, peer_id),
  CONSTRAINT fk_reads_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Notifications ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS notifications (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id     BIGINT UNSIGNED NOT NULL,
  kind        VARCHAR(16) CHARACTER SET ascii NOT NULL, -- friend-request, friend-accepted, invite, mention
  actor_id    BIGINT UNSIGNED NOT NULL,
  room_id     BIGINT UNSIGNED NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  read_at     DATETIME(3) NULL,
  PRIMARY KEY (id),
  KEY idx_notifications_user (user_id, id),
  KEY idx_notifications_time (created_at),
  CONSTRAINT fk_notifications_user  FOREIGN KEY (user_id)  REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_notifications_actor FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_notifications_room  FOREIGN KEY (room_id)  REFERENCES rooms (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
