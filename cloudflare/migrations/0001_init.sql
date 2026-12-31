-- Brasilpédia no Cloudflare D1 (plano gratuito).
-- Mesma estrutura do espaço Muse, mais contas com login seguro e mídia (R2).
-- E-mails ficam só nesta tabela, para login; nunca são exibidos na wiki.
-- Senhas: apenas hash PBKDF2-SHA256 com salt por usuário.
-- Sessões: apenas o SHA-256 do token do cookie.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  public_id TEXT,
  email TEXT,
  password_hash TEXT,
  password_salt TEXT,
  password_iterations INTEGER,
  display_name TEXT NOT NULL,
  bio TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'editor',
  blocked INTEGER NOT NULL DEFAULT 0,
  profile_public INTEGER NOT NULL DEFAULT 1,
  show_contributions INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX users_public_id_idx ON users (public_id);
CREATE UNIQUE INDEX users_email_idx ON users (email);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);

CREATE TABLE auth_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bucket TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX auth_attempts_bucket_idx ON auth_attempts (bucket, created_at);

CREATE TABLE articles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Geral',
  tags TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'published',
  protection TEXT NOT NULL DEFAULT 'open',
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX articles_slug_idx ON articles (slug);

CREATE TABLE revisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id INTEGER NOT NULL,
  editor_id TEXT NOT NULL,
  editor_name TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Geral',
  tags TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  edit_summary TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX revisions_article_idx ON revisions (article_id, id);
CREATE INDEX revisions_editor_idx ON revisions (editor_id, id);

CREATE TABLE comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  article_id INTEGER NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX comments_article_idx ON comments (article_id, id);

CREATE TABLE watchlist (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  article_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX watchlist_user_article_idx ON watchlist (user_id, article_id);

-- Metadados das imagens guardadas no R2 (bucket livrepedia-media).
CREATE TABLE media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  r2_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX media_key_idx ON media (r2_key);
CREATE INDEX media_owner_idx ON media (owner_id);
