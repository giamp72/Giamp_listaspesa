-- Password temporanea chiesta da "Password dimenticata?". Sta a parte finché non viene usata:
-- fino ad allora vale ancora la password di prima.
ALTER TABLE users ADD COLUMN reset_hash TEXT;
ALTER TABLE users ADD COLUMN reset_expires_at TEXT;
