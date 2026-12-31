-- Códigos temporários de convite (painel de administração).
-- Só o SHA-256 do código é guardado; o valor completo aparece uma única
-- vez, na criação. Na listagem, só o prefixo é mostrado.

CREATE TABLE IF NOT EXISTS invite_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_hash TEXT NOT NULL,
  prefix TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  note TEXT NOT NULL DEFAULT '',
  max_uses INTEGER NOT NULL DEFAULT 1,
  uses_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_by_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_by_name TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS invite_codes_hash_idx ON invite_codes (code_hash);

-- Registro de quem usou cada código (pseudônimo na época do uso).
CREATE TABLE IF NOT EXISTS invite_code_uses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code_id INTEGER NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  used_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS invite_code_uses_code_user_idx ON invite_code_uses (code_id, user_id);
