-- path 保留前导斜杠，不包含域名。created_at 为 Unix 毫秒时间戳。
CREATE TABLE IF NOT EXISTS media (
    path       TEXT PRIMARY KEY NOT NULL CHECK (substr(path, 1, 1) = '/'),
    file_id    TEXT NOT NULL,
    message_id INTEGER,
    file_size  INTEGER NOT NULL CHECK (file_size > 0),
    mime_type  TEXT NOT NULL,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS media_created_at_path
    ON media (created_at DESC, path DESC);
