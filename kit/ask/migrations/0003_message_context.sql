-- Per-turn context the website sent with a visitor message (ask.context with store: true),
-- as JSON. NULL otherwise. Deleted with the message text at retention.
ALTER TABLE messages ADD COLUMN context TEXT;
