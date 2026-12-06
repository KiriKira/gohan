-- Access control: Telegram group membership (auto) + manual approval
ALTER TABLE users ADD COLUMN in_group INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN is_group_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN group_checked_at INTEGER;
-- NULL = never requested, 'pending' | 'approved' | 'rejected'
ALTER TABLE users ADD COLUMN approval TEXT;
ALTER TABLE users ADD COLUMN approval_note TEXT;
ALTER TABLE users ADD COLUMN requested_at INTEGER;
ALTER TABLE users ADD COLUMN reviewed_by INTEGER;
ALTER TABLE users ADD COLUMN reviewed_at INTEGER;
-- The bot's approval message in the group, so it can be updated after a decision
ALTER TABLE users ADD COLUMN request_chat_id INTEGER;
ALTER TABLE users ADD COLUMN request_msg_id INTEGER;
CREATE INDEX users_approval ON users(approval);
