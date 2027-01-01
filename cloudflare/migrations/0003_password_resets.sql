-- Tokens de uso único para redefinição de senha ("Esqueci minha senha").
-- Só o SHA-256 do token é guardado; o valor completo vai apenas no link
-- enviado por e-mail. Expira em 1 hora e só pode ser usado uma vez.

CREATE TABLE IF NOT EXISTS password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS password_resets_hash_idx ON password_resets (token_hash);
CREATE INDEX IF NOT EXISTS password_resets_user_idx ON password_resets (user_id);
