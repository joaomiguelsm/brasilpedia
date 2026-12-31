// Brasilpédia schema: contributors (pseudonymous), articles, revisions,
// talk comments and watchlists. Identity keys come from the verified
// viewer; real names are never stored here.
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  // Viewer key: "owner:<userId>", "peer:<museId>" — never a real name.
  id: text("id").primaryKey(),
  // Opaque public identifier shown in URLs/profile links; unrelated to the
  // platform identity key above, which never leaves the server.
  publicId: text("public_id"),
  displayName: text("display_name").notNull(),
  bio: text("bio").notNull().default(""),
  role: text("role", { enum: ["editor", "revisor", "administrador", "burocrata"] })
    .notNull()
    .default("editor"),
  blocked: integer("blocked", { mode: "boolean" }).notNull().default(false),
  profilePublic: integer("profile_public", { mode: "boolean" }).notNull().default(true),
  showContributions: integer("show_contributions", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const articles = sqliteTable("articles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  slug: text("slug").notNull(),
  title: text("title").notNull(),
  summary: text("summary").notNull().default(""),
  category: text("category").notNull().default("Geral"),
  tags: text("tags").notNull().default(""),
  content: text("content").notNull(),
  status: text("status", { enum: ["published", "deleted"] }).notNull().default("published"),
  protection: text("protection", { enum: ["open", "semi", "full"] }).notNull().default("open"),
  createdBy: text("created_by").notNull(),
  updatedBy: text("updated_by").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex("articles_slug_idx").on(t.slug)]);

export const revisions = sqliteTable("revisions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  articleId: integer("article_id").notNull(),
  editorId: text("editor_id").notNull(),
  editorName: text("editor_name").notNull(),
  title: text("title").notNull(),
  summary: text("summary").notNull().default(""),
  category: text("category").notNull().default("Geral"),
  tags: text("tags").notNull().default(""),
  content: text("content").notNull(),
  editSummary: text("edit_summary").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

export const comments = sqliteTable("comments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  articleId: integer("article_id").notNull(),
  authorId: text("author_id").notNull(),
  authorName: text("author_name").notNull(),
  body: text("body").notNull(),
  deleted: integer("deleted", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
});

// Códigos temporários de convite gerados no painel de administração.
// Só o SHA-256 do código é guardado; o valor completo aparece uma única
// vez, na criação. Na listagem, só o prefixo é mostrado.
export const inviteCodes = sqliteTable("invite_codes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  codeHash: text("code_hash").notNull(),
  prefix: text("prefix").notNull(),
  role: text("role", { enum: ["editor", "revisor", "administrador", "burocrata"] })
    .notNull()
    .default("editor"),
  note: text("note").notNull().default(""),
  maxUses: integer("max_uses").notNull().default(1),
  usesCount: integer("uses_count").notNull().default(0),
  createdBy: text("created_by").notNull(),
  createdByName: text("created_by_name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
  revokedByName: text("revoked_by_name"),
}, (t) => [uniqueIndex("invite_codes_hash_idx").on(t.codeHash)]);

// Registro de quem usou cada código (pseudônimo na época do uso).
export const inviteCodeUses = sqliteTable("invite_code_uses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  codeId: integer("code_id").notNull(),
  userId: text("user_id").notNull(),
  userName: text("user_name").notNull(),
  usedAt: integer("used_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex("invite_code_uses_code_user_idx").on(t.codeId, t.userId)]);

export const watchlist = sqliteTable("watchlist", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: text("user_id").notNull(),
  articleId: integer("article_id").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex("watchlist_user_article_idx").on(t.userId, t.articleId)]);
