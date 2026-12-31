// Brasilpédia — collaborative general wiki.
// Identity comes only from the verified ctx.viewer; real names are never
// stored or shown. Contributors act under a chosen pseudonym. All content
// is contributed under CC BY-SA 4.0 (acceptance required on every edit).
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import * as schema from "./schema";

type Role = "editor" | "revisor" | "administrador" | "burocrata";
const ROLE_RANK: Record<Role, number> = { editor: 1, revisor: 2, administrador: 3, burocrata: 4 };
const roleSchema = z.enum(["editor", "revisor", "administrador", "burocrata"]);

interface Identity {
  key: string;
  isOwner: boolean;
  canContribute: boolean;
}

function identity(ctx: Ctx): Identity | null {
  const v = ctx.viewer;
  if (!v) return null;
  if (v.source === "local") {
    if (v.onBehalfOf) {
      return { key: `peer:${v.onBehalfOf.museId}`, isOwner: false, canContribute: v.onBehalfOf.role !== "view" };
    }
    return { key: `owner:${v.userId}`, isOwner: v.isOwner, canContribute: true };
  }
  if (v.source === "peer") {
    return { key: `peer:${v.museId}`, isOwner: false, canContribute: v.role !== "view" };
  }
  return null; // share-link guest: read-only, unnamed
}

function defaultHandle(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
  return `Colaborador-${h.toString(36).slice(0, 5)}`;
}

type UserRow = typeof schema.users.$inferSelect;

async function findUser(ctx: Ctx, key: string): Promise<UserRow | null> {
  const rows = await ctx.db<typeof schema>().select().from(schema.users).where(eq(schema.users.id, key)).limit(1);
  return rows[0] ?? null;
}

function newPublicId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let out = "u-";
  for (let i = 0; i < 12; i++) out += chars[Math.floor(Math.random() * chars.length)];
  return out;
}

/** Creates the contributor row on first write (never on read). */
async function ensureUser(ctx: Ctx, idn: Identity): Promise<UserRow> {
  const existing = await findUser(ctx, idn.key);
  if (existing) {
    const patch: Partial<UserRow> = {};
    if (idn.isOwner && existing.role !== "burocrata") patch.role = "burocrata";
    if (!existing.publicId) patch.publicId = newPublicId();
    if (Object.keys(patch).length) {
      await ctx.db<typeof schema>().update(schema.users)
        .set({ ...patch, updatedAt: new Date() })
        .where(eq(schema.users.id, idn.key));
      return { ...existing, ...patch };
    }
    return existing;
  }
  const [row] = await ctx.db<typeof schema>().insert(schema.users).values({
    id: idn.key,
    publicId: newPublicId(),
    displayName: defaultHandle(idn.key),
    role: idn.isOwner ? "burocrata" : "editor",
  }).returning();
  if (!row) throw new Error("Não foi possível criar seu perfil de colaborador.");
  return row;
}

function effectiveRole(idn: Identity | null, user: UserRow | null): Role | null {
  if (!idn) return null;
  if (idn.isOwner) return "burocrata";
  return user?.role ?? "editor";
}

async function requireContributor(ctx: Ctx): Promise<{ idn: Identity; user: UserRow; role: Role }> {
  const idn = identity(ctx);
  if (!idn || !idn.canContribute) {
    throw new Error("Você está em modo de leitura. Peça acesso de edição a quem compartilhou a wiki para contribuir.");
  }
  const user = await ensureUser(ctx, idn);
  if (user.blocked && !idn.isOwner) {
    throw new Error("Sua conta de colaborador está bloqueada pela administração. Fale com um administrador para recorrer.");
  }
  return { idn, user, role: effectiveRole(idn, user) ?? "editor" };
}

async function requireRole(ctx: Ctx, min: Role): Promise<{ idn: Identity; user: UserRow; role: Role }> {
  const c = await requireContributor(ctx);
  if (ROLE_RANK[c.role] < ROLE_RANK[min]) {
    throw new Error(`Esta ação exige o cargo de ${min} ou superior.`);
  }
  return c;
}

// ---- Códigos temporários de convite ----
// Administradores geram códigos de editor/revisor; burocratas, de qualquer
// cargo. Só o SHA-256 do código fica no banco — o valor completo é mostrado
// uma única vez, na criação, e a listagem mostra só o prefixo.

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newInviteCode(): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return `convite-${[...buf].map((b) => chars[b % chars.length]).join("")}`;
}

type InviteCodeRow = typeof schema.inviteCodes.$inferSelect;

function inviteStatus(c: InviteCodeRow, now = new Date()): "ativo" | "expirado" | "revogado" | "esgotado" {
  if (c.revokedAt) return "revogado";
  if (c.expiresAt.getTime() <= now.getTime()) return "expirado";
  if (c.usesCount >= c.maxUses) return "esgotado";
  return "ativo";
}

const inviteCodeSchema = z.object({
  id: z.number(), prefix: z.string(), role: roleSchema, note: z.string(),
  maxUses: z.number(), usesCount: z.number(),
  status: z.enum(["ativo", "expirado", "revogado", "esgotado"]),
  createdByName: z.string(), createdAt: z.string(), expiresAt: z.string(),
  revokedByName: z.string().nullable(), revokedAt: z.string().nullable(),
  uses: z.array(z.object({ userName: z.string(), usedAt: z.string() })),
});

export function slugify(title: string): string {
  return title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "artigo";
}

function normalize(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

type ArticleRow = typeof schema.articles.$inferSelect;

function articleCard(a: ArticleRow) {
  return {
    id: a.id, slug: a.slug, title: a.title, summary: a.summary,
    category: a.category, tags: a.tags, protection: a.protection,
    status: a.status, updatedAt: a.updatedAt.toISOString(), createdAt: a.createdAt.toISOString(),
  };
}

const cardSchema = z.object({
  id: z.number(), slug: z.string(), title: z.string(), summary: z.string(),
  category: z.string(), tags: z.string(),
  protection: z.enum(["open", "semi", "full"]),
  status: z.enum(["published", "deleted"]),
  updatedAt: z.string(), createdAt: z.string(),
});

const meSchema = z.object({
  id: z.string(), displayName: z.string(), bio: z.string(), role: roleSchema,
  blocked: z.boolean(), profilePublic: z.boolean(), showContributions: z.boolean(),
  isOwner: z.boolean(), registered: z.boolean(),
}).nullable();

async function meOf(ctx: Ctx) {
  const idn = identity(ctx);
  if (!idn) return { me: null, canContribute: false };
  const user = await findUser(ctx, idn.key);
  return {
    canContribute: idn.canContribute,
    me: {
      id: user?.publicId ?? "",
      displayName: user?.displayName ?? defaultHandle(idn.key),
      bio: user?.bio ?? "",
      role: effectiveRole(idn, user) ?? "editor",
      blocked: user?.blocked ?? false,
      profilePublic: user?.profilePublic ?? true,
      showContributions: user?.showContributions ?? true,
      isOwner: idn.isOwner,
      registered: !!user,
    },
  };
}

/** Map internal identity keys to opaque public contributor ids. */
async function publicIdMap(ctx: Ctx): Promise<Map<string, string>> {
  const users = await ctx.db<typeof schema>().select().from(schema.users);
  return new Map(users.map((u) => [u.id, u.publicId ?? "desconhecido"]));
}

async function findUserByPublicId(ctx: Ctx, publicId: string): Promise<UserRow | null> {
  const rows = await ctx.db<typeof schema>().select().from(schema.users)
    .where(eq(schema.users.publicId, publicId)).limit(1);
  return rows[0] ?? null;
}

/** Deleted articles (and their history/comments) are admin-only. */
async function assertArticleVisible(ctx: Ctx, article: ArticleRow): Promise<void> {
  if (article.status !== "deleted") return;
  const { me } = await meOf(ctx);
  if (!me || ROLE_RANK[me.role] < ROLE_RANK.administrador) {
    throw new Error("Artigo não encontrado.");
  }
}

async function publishedArticles(ctx: Ctx): Promise<ArticleRow[]> {
  const rows = await ctx.db<typeof schema>().select().from(schema.articles)
    .where(eq(schema.articles.status, "published"))
    .orderBy(desc(schema.articles.updatedAt));
  return rows;
}

const licenseField = z.literal(true, {
  error: "Para publicar, confirme que você concorda em licenciar sua contribuição sob CC BY-SA 4.0.",
});

const articleInput = {
  title: z.string().trim().min(2, "O título precisa de pelo menos 2 caracteres.").max(160),
  summary: z.string().trim().max(600).default(""),
  category: z.string().trim().min(1).max(60).default("Geral"),
  tags: z.string().trim().max(300).default(""),
  content: z.string().trim().min(20, "Escreva pelo menos um parágrafo (20 caracteres).").max(60000),
  licenseAccepted: licenseField,
};

export const Actions = {
  getHome: defineAction({
    description: "Página inicial da wiki: estatísticas, artigos recentes, mudanças recentes, categorias e o perfil de quem está vendo.",
    request: z.object({}),
    response: z.object({
      me: meSchema,
      canContribute: z.boolean(),
      // "muse" neste espaço (identidade da plataforma); a versão Cloudflare
      // (cloudflare/src/index.ts) responde "cloudflare" e habilita login próprio.
      authMode: z.enum(["muse", "cloudflare"]),
      turnstileSiteKey: z.string(),
      stats: z.object({ articles: z.number(), revisions: z.number(), contributors: z.number(), categories: z.number() }),
      featured: cardSchema.nullable(),
      recent: z.array(cardSchema),
      recentChanges: z.array(z.object({
        revisionId: z.number(), slug: z.string(), title: z.string(),
        editorName: z.string(), editSummary: z.string(), createdAt: z.string(),
      })),
      categories: z.array(z.object({ name: z.string(), count: z.number() })),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const [articles, revisions, users, { me, canContribute }] = await Promise.all([
        publishedArticles(ctx),
        db.select().from(schema.revisions).orderBy(desc(schema.revisions.id)).limit(200),
        db.select().from(schema.users),
        meOf(ctx),
      ]);
      const byId = new Map(articles.map((a) => [a.id, a]));
      const revCount = new Map<number, number>();
      for (const r of revisions) revCount.set(r.articleId, (revCount.get(r.articleId) ?? 0) + 1);
      const featured = articles.length
        ? [...articles].sort((a, b) => (revCount.get(b.id) ?? 0) - (revCount.get(a.id) ?? 0)
            || b.updatedAt.getTime() - a.updatedAt.getTime())[0] ?? null
        : null;
      const catMap = new Map<string, number>();
      for (const a of articles) catMap.set(a.category, (catMap.get(a.category) ?? 0) + 1);
      return {
        me, canContribute, authMode: "muse" as const, turnstileSiteKey: "",
        stats: {
          articles: articles.length,
          revisions: revisions.length,
          contributors: users.length,
          categories: catMap.size,
        },
        featured: featured ? articleCard(featured) : null,
        recent: articles.slice(0, 12).map(articleCard),
        recentChanges: revisions
          .filter((r) => byId.has(r.articleId))
          .slice(0, 15)
          .map((r) => ({
            revisionId: r.id, slug: byId.get(r.articleId)?.slug ?? "", title: r.title,
            editorName: r.editorName, editSummary: r.editSummary,
            createdAt: r.createdAt.toISOString(),
          })),
        categories: [...catMap.entries()].map(([name, count]) => ({ name, count }))
          .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
      };
    },
  }),

  searchArticles: defineAction({
    description: "Busca artigos por texto e/ou categoria.",
    request: z.object({
      query: z.string().trim().max(200).default(""),
      category: z.string().trim().max(60).default(""),
    }),
    response: z.object({ results: z.array(cardSchema) }),
    async handler(ctx, args) {
      const articles = await publishedArticles(ctx);
      const q = normalize(args.query);
      const scored = articles
        .filter((a) => !args.category || a.category === args.category)
        .map((a) => {
          if (!q) return { a, score: 0 };
          let score = -1;
          if (normalize(a.title).includes(q)) score = 3;
          else if (normalize(a.tags).includes(q) || normalize(a.category).includes(q)) score = 2;
          else if (normalize(a.summary).includes(q) || normalize(a.content).includes(q)) score = 1;
          return { a, score };
        })
        .filter((x) => x.score >= 0)
        .sort((x, y) => y.score - x.score || y.a.updatedAt.getTime() - x.a.updatedAt.getTime());
      return { results: scored.slice(0, 60).map((x) => articleCard(x.a)) };
    },
  }),

  getArticle: defineAction({
    description: "Lê um artigo pelo slug, com contribuidores (atribuição CC BY-SA), links internos existentes e permissões de quem vê.",
    request: z.object({ slug: z.string().trim().min(1).max(120) }),
    response: z.object({
      found: z.boolean(),
      article: cardSchema.extend({ content: z.string() }).nullable(),
      contributors: z.array(z.string()),
      existingSlugs: z.array(z.string()),
      revisionCount: z.number(),
      commentCount: z.number(),
      watching: z.boolean(),
      canEdit: z.boolean(),
      me: meSchema,
      canContribute: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { me, canContribute } = await meOf(ctx);
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      const isAdmin = me !== null && ROLE_RANK[me.role] >= ROLE_RANK.administrador;
      if (!article || (article.status === "deleted" && !isAdmin)) {
        return {
          found: false, article: null, contributors: [], existingSlugs: [],
          revisionCount: 0, commentCount: 0, watching: false, canEdit: false, me, canContribute,
        };
      }
      const [revisions, comments, all] = await Promise.all([
        db.select().from(schema.revisions).where(eq(schema.revisions.articleId, article.id))
          .orderBy(asc(schema.revisions.id)),
        db.select().from(schema.comments).where(eq(schema.comments.articleId, article.id)),
        publishedArticles(ctx),
      ]);
      const contributors = [...new Set(revisions.map((r) => r.editorName))];
      const linked = [...article.content.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)]
        .map((m) => slugify(m[1] ?? ""));
      const existing = new Set(all.map((a) => a.slug));
      let watching = false;
      const idn = identity(ctx);
      if (idn) {
        const w = await db.select().from(schema.watchlist)
          .where(eq(schema.watchlist.userId, idn.key));
        watching = w.some((x) => x.articleId === article.id);
      }
      const role = me?.role ?? null;
      const canEdit = canContribute && !(me?.blocked) && role !== null && (
        article.protection === "open" ||
        (article.protection === "semi" && ROLE_RANK[role] >= ROLE_RANK.revisor) ||
        (article.protection === "full" && ROLE_RANK[role] >= ROLE_RANK.administrador)
      );
      return {
        found: true,
        article: { ...articleCard(article), content: article.content },
        contributors,
        existingSlugs: linked.filter((s) => existing.has(s)),
        revisionCount: revisions.length,
        commentCount: comments.filter((c) => !c.deleted).length,
        watching, canEdit, me, canContribute,
      };
    },
  }),

  createArticle: defineAction({
    description: "Cria um artigo novo sobre qualquer assunto, licenciando a contribuição sob CC BY-SA 4.0.",
    request: z.object(articleInput),
    response: z.object({ slug: z.string() }),
    async handler(ctx, args) {
      const { user } = await requireContributor(ctx);
      const db = ctx.db<typeof schema>();
      const slug = slugify(args.title);
      const existing = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, slug)).limit(1);
      if (existing[0]?.status === "published") {
        throw new Error(`Já existe um artigo chamado “${existing[0].title}”. Abra-o e use Editar para melhorar o texto.`);
      }
      if (existing[0]?.status === "deleted") {
        throw new Error("Um artigo com esse título foi excluído pela administração. Escolha outro título ou peça a restauração a um administrador.");
      }
      const now = new Date();
      const [article] = await db.insert(schema.articles).values({
        slug, title: args.title, summary: args.summary, category: args.category,
        tags: args.tags, content: args.content,
        createdBy: user.id, updatedBy: user.id, createdAt: now, updatedAt: now,
      }).returning();
      if (!article) throw new Error("Não foi possível criar o artigo.");
      await db.insert(schema.revisions).values({
        articleId: article.id, editorId: user.id, editorName: user.displayName,
        title: args.title, summary: args.summary, category: args.category,
        tags: args.tags, content: args.content, editSummary: "Criação do artigo",
      });
      ctx.invalidateQueries();
      return { slug };
    },
  }),

  updateArticle: defineAction({
    description: "Edita um artigo existente, registrando uma nova revisão no histórico.",
    request: z.object({
      slug: z.string().trim().min(1).max(120),
      ...articleInput,
      editSummary: z.string().trim().max(300).default(""),
    }),
    response: z.object({ slug: z.string() }),
    async handler(ctx, args) {
      const { user, role } = await requireContributor(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      if (!article || article.status === "deleted") throw new Error("Artigo não encontrado.");
      if (article.protection === "semi" && ROLE_RANK[role] < ROLE_RANK.revisor) {
        throw new Error("Este artigo está semiprotegido: só revisores ou superiores podem editá-lo. Sugira a mudança na página de discussão.");
      }
      if (article.protection === "full" && ROLE_RANK[role] < ROLE_RANK.administrador) {
        throw new Error("Este artigo está protegido: só administradores podem editá-lo. Sugira a mudança na página de discussão.");
      }
      const newSlug = slugify(args.title);
      if (newSlug !== article.slug) {
        const clash = await db.select().from(schema.articles)
          .where(eq(schema.articles.slug, newSlug)).limit(1);
        if (clash[0]) throw new Error(`Já existe um artigo chamado “${clash[0].title}”.`);
      }
      await db.update(schema.articles).set({
        slug: newSlug, title: args.title, summary: args.summary, category: args.category,
        tags: args.tags, content: args.content, updatedBy: user.id, updatedAt: new Date(),
      }).where(eq(schema.articles.id, article.id));
      await db.insert(schema.revisions).values({
        articleId: article.id, editorId: user.id, editorName: user.displayName,
        title: args.title, summary: args.summary, category: args.category,
        tags: args.tags, content: args.content,
        editSummary: args.editSummary || "Edição",
      });
      ctx.invalidateQueries();
      return { slug: newSlug };
    },
  }),

  getHistory: defineAction({
    description: "Histórico de revisões de um artigo, da mais recente à mais antiga.",
    request: z.object({ slug: z.string().trim().min(1).max(120) }),
    response: z.object({
      title: z.string(),
      revisions: z.array(z.object({
        id: z.number(), editorId: z.string(), editorName: z.string(),
        editSummary: z.string(), size: z.number(), createdAt: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      if (!article) throw new Error("Artigo não encontrado.");
      await assertArticleVisible(ctx, article);
      const pub = await publicIdMap(ctx);
      const revisions = await db.select().from(schema.revisions)
        .where(eq(schema.revisions.articleId, article.id))
        .orderBy(desc(schema.revisions.id));
      return {
        title: article.title,
        revisions: revisions.map((r) => ({
          id: r.id, editorId: pub.get(r.editorId) ?? "desconhecido", editorName: r.editorName,
          editSummary: r.editSummary, size: r.content.length,
          createdAt: r.createdAt.toISOString(),
        })),
      };
    },
  }),

  getRevision: defineAction({
    description: "Lê o conteúdo completo de uma revisão antiga.",
    request: z.object({ revisionId: z.number().int().positive() }),
    response: z.object({
      slug: z.string(), title: z.string(), summary: z.string(), category: z.string(),
      tags: z.string(), content: z.string(), editorName: z.string(),
      editSummary: z.string(), createdAt: z.string(), isCurrent: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.revisions)
        .where(eq(schema.revisions.id, args.revisionId)).limit(1);
      const rev = rows[0];
      if (!rev) throw new Error("Revisão não encontrada.");
      const arts = await db.select().from(schema.articles)
        .where(eq(schema.articles.id, rev.articleId)).limit(1);
      const article = arts[0];
      if (!article) throw new Error("Artigo não encontrado.");
      await assertArticleVisible(ctx, article);
      const latest = await db.select().from(schema.revisions)
        .where(eq(schema.revisions.articleId, rev.articleId))
        .orderBy(desc(schema.revisions.id)).limit(1);
      return {
        slug: article.slug, title: rev.title, summary: rev.summary, category: rev.category,
        tags: rev.tags, content: rev.content, editorName: rev.editorName,
        editSummary: rev.editSummary, createdAt: rev.createdAt.toISOString(),
        isCurrent: latest[0]?.id === rev.id,
      };
    },
  }),

  revertArticle: defineAction({
    description: "Reverte um artigo para uma revisão anterior (revisor ou superior).",
    request: z.object({ revisionId: z.number().int().positive() }),
    response: z.object({ slug: z.string() }),
    async handler(ctx, args) {
      const { user, role } = await requireRole(ctx, "revisor");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.revisions)
        .where(eq(schema.revisions.id, args.revisionId)).limit(1);
      const rev = rows[0];
      if (!rev) throw new Error("Revisão não encontrada.");
      const arts = await db.select().from(schema.articles)
        .where(eq(schema.articles.id, rev.articleId)).limit(1);
      const article = arts[0];
      if (!article || article.status === "deleted") throw new Error("Artigo não encontrado.");
      if (article.protection === "full" && ROLE_RANK[role] < ROLE_RANK.administrador) {
        throw new Error("Este artigo está protegido: só administradores podem revertê-lo.");
      }
      await db.update(schema.articles).set({
        title: rev.title, summary: rev.summary, category: rev.category,
        tags: rev.tags, content: rev.content, updatedBy: user.id, updatedAt: new Date(),
      }).where(eq(schema.articles.id, article.id));
      await db.insert(schema.revisions).values({
        articleId: article.id, editorId: user.id, editorName: user.displayName,
        title: rev.title, summary: rev.summary, category: rev.category,
        tags: rev.tags, content: rev.content,
        editSummary: `Reversão para a revisão de ${rev.createdAt.toLocaleDateString("pt-BR")} (${rev.editorName})`,
      });
      ctx.invalidateQueries();
      return { slug: article.slug };
    },
  }),

  listComments: defineAction({
    description: "Comentários da página de discussão de um artigo.",
    request: z.object({ slug: z.string().trim().min(1).max(120) }),
    response: z.object({
      comments: z.array(z.object({
        id: z.number(), authorId: z.string(), authorName: z.string(),
        body: z.string(), deleted: z.boolean(), createdAt: z.string(), mine: z.boolean(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      if (!article) throw new Error("Artigo não encontrado.");
      await assertArticleVisible(ctx, article);
      const pub = await publicIdMap(ctx);
      const idn = identity(ctx);
      const comments = await db.select().from(schema.comments)
        .where(eq(schema.comments.articleId, article.id))
        .orderBy(asc(schema.comments.id));
      return {
        comments: comments.map((c) => ({
          id: c.id, authorId: pub.get(c.authorId) ?? "desconhecido", authorName: c.authorName,
          body: c.deleted ? "" : c.body, deleted: c.deleted,
          createdAt: c.createdAt.toISOString(), mine: idn?.key === c.authorId,
        })),
      };
    },
  }),

  addComment: defineAction({
    description: "Publica um comentário na discussão de um artigo, sob CC BY-SA 4.0.",
    request: z.object({
      slug: z.string().trim().min(1).max(120),
      body: z.string().trim().min(1, "Escreva um comentário.").max(4000),
      licenseAccepted: licenseField,
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { user } = await requireContributor(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      if (!article || article.status === "deleted") throw new Error("Artigo não encontrado.");
      await db.insert(schema.comments).values({
        articleId: article.id, authorId: user.id, authorName: user.displayName, body: args.body,
      });
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteComment: defineAction({
    description: "Remove um comentário da discussão (autor, revisor ou superior).",
    request: z.object({ commentId: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { user, role } = await requireContributor(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.comments)
        .where(eq(schema.comments.id, args.commentId)).limit(1);
      const comment = rows[0];
      if (!comment) throw new Error("Comentário não encontrado.");
      if (comment.authorId !== user.id && ROLE_RANK[role] < ROLE_RANK.revisor) {
        throw new Error("Só o autor ou um revisor pode remover este comentário.");
      }
      await db.update(schema.comments).set({ deleted: true })
        .where(eq(schema.comments.id, comment.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  toggleWatch: defineAction({
    description: "Adiciona ou remove um artigo da sua lista de artigos vigiados.",
    request: z.object({ slug: z.string().trim().min(1).max(120) }),
    response: z.object({ watching: z.boolean() }),
    async handler(ctx, args) {
      const { user } = await requireContributor(ctx);
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      if (!article) throw new Error("Artigo não encontrado.");
      const existing = await db.select().from(schema.watchlist)
        .where(eq(schema.watchlist.userId, user.id));
      const mine = existing.find((w) => w.articleId === article.id);
      if (mine) {
        await db.delete(schema.watchlist).where(eq(schema.watchlist.id, mine.id));
        ctx.invalidateQueries();
        return { watching: false };
      }
      await db.insert(schema.watchlist).values({ userId: user.id, articleId: article.id });
      ctx.invalidateQueries();
      return { watching: true };
    },
  }),

  listWatchlist: defineAction({
    description: "Artigos que você está vigiando, com as edições mais recentes.",
    request: z.object({}),
    response: z.object({ articles: z.array(cardSchema) }),
    async handler(ctx) {
      const idn = identity(ctx);
      if (!idn) return { articles: [] };
      const db = ctx.db<typeof schema>();
      const watched = await db.select().from(schema.watchlist)
        .where(eq(schema.watchlist.userId, idn.key));
      const ids = new Set(watched.map((w) => w.articleId));
      const articles = await publishedArticles(ctx);
      return { articles: articles.filter((a) => ids.has(a.id)).map(articleCard) };
    },
  }),

  randomArticle: defineAction({
    description: "Escolhe um artigo aleatório da wiki.",
    request: z.object({}),
    response: z.object({ slug: z.string().nullable() }),
    async handler(ctx) {
      const articles = await publishedArticles(ctx);
      if (!articles.length) return { slug: null };
      const pick = articles[Math.floor(Math.random() * articles.length)];
      return { slug: pick?.slug ?? null };
    },
  }),

  checkPseudonym: defineAction({
    description: "Verifica se um pseudônimo está livre (sem diferenciar maiúsculas ou acentos) e sugere uma variante com número se já estiver em uso.",
    request: z.object({
      displayName: z.string().trim().min(1).max(40),
    }),
    response: z.object({
      available: z.boolean(),
      suggestion: z.string().nullable(),
    }),
    async handler(ctx, args) {
      const name = args.displayName.trim();
      if (name.length < 2) return { available: false, suggestion: null };
      const idn = identity(ctx);
      const users = await ctx.db<typeof schema>().select().from(schema.users);
      const taken = new Set(
        users.filter((u) => u.id !== idn?.key).map((u) => normalize(u.displayName).replace(/\s+/g, " ")),
      );
      if (!taken.has(normalize(name).replace(/\s+/g, " "))) {
        return { available: true, suggestion: null };
      }
      // Variante livre com sufixo numérico, no estilo Nome_4821.
      for (let i = 0; i < 40; i++) {
        const n = i < 25 ? 10 + Math.floor(Math.random() * 9990) : i - 23;
        const suffix = `_${n}`;
        const candidate = `${name.slice(0, 40 - suffix.length)}${suffix}`;
        if (!taken.has(normalize(candidate))) return { available: false, suggestion: candidate };
      }
      return { available: false, suggestion: null };
    },
  }),

  updateProfile: defineAction({
    description: "Atualiza seu pseudônimo, bio e preferências de privacidade.",
    request: z.object({
      displayName: z.string().trim().min(2, "Use pelo menos 2 caracteres no pseudônimo.").max(40),
      bio: z.string().trim().max(500).default(""),
      profilePublic: z.boolean(),
      showContributions: z.boolean(),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { user } = await requireContributor(ctx);
      const others = await ctx.db<typeof schema>().select().from(schema.users);
      const wanted = normalize(args.displayName).replace(/\s+/g, " ");
      if (others.some((u) => u.id !== user.id
        && normalize(u.displayName).replace(/\s+/g, " ") === wanted)) {
        throw new Error("Esse pseudônimo já está em uso. Gere outro ou acrescente um número, ex.: Nome_4821.");
      }
      await ctx.db<typeof schema>().update(schema.users).set({
        displayName: args.displayName, bio: args.bio,
        profilePublic: args.profilePublic, showContributions: args.showContributions,
        updatedAt: new Date(),
      }).where(eq(schema.users.id, user.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  getUserProfile: defineAction({
    description: "Perfil público de um colaborador, respeitando as preferências de privacidade dele.",
    request: z.object({ userId: z.string().trim().min(1).max(200) }),
    response: z.object({
      found: z.boolean(), displayName: z.string(), role: roleSchema,
      bio: z.string(), privateProfile: z.boolean(), memberSince: z.string(),
      contributions: z.array(z.object({
        revisionId: z.number(), slug: z.string(), title: z.string(),
        editSummary: z.string(), createdAt: z.string(),
      })),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const user = await findUserByPublicId(ctx, args.userId);
      if (!user) {
        return { found: false, displayName: "", role: "editor" as Role, bio: "", privateProfile: false, memberSince: "", contributions: [] };
      }
      const idn = identity(ctx);
      const isSelf = idn?.key === user.id;
      const { me } = await meOf(ctx);
      const isAdmin = me !== null && ROLE_RANK[me.role] >= ROLE_RANK.administrador;
      const canSee = user.profilePublic || isSelf || isAdmin;
      let contributions: { revisionId: number; slug: string; title: string; editSummary: string; createdAt: string }[] = [];
      if (canSee && (user.showContributions || isSelf || isAdmin)) {
        const revs = await db.select().from(schema.revisions)
          .where(eq(schema.revisions.editorId, user.id))
          .orderBy(desc(schema.revisions.id)).limit(50);
        const articles = await publishedArticles(ctx);
        const byId = new Map(articles.map((a) => [a.id, a]));
        contributions = revs.filter((r) => byId.has(r.articleId)).map((r) => ({
          revisionId: r.id, slug: byId.get(r.articleId)?.slug ?? "", title: r.title,
          editSummary: r.editSummary, createdAt: r.createdAt.toISOString(),
        }));
      }
      return {
        found: true, displayName: user.displayName, role: user.role,
        bio: canSee ? user.bio : "", privateProfile: !canSee,
        memberSince: user.createdAt.toISOString(), contributions,
      };
    },
  }),

  // ---- Administração ----

  adminOverview: defineAction({
    description: "Painel de administração: colaboradores, cargos, bloqueios e artigos excluídos (administrador ou superior).",
    request: z.object({}),
    response: z.object({
      users: z.array(z.object({
        id: z.string(), displayName: z.string(), role: roleSchema,
        blocked: z.boolean(), edits: z.number(), memberSince: z.string(),
      })),
      deleted: z.array(cardSchema),
      myRole: roleSchema,
    }),
    async handler(ctx) {
      const { role } = await requireRole(ctx, "administrador");
      const db = ctx.db<typeof schema>();
      const [users, revisions, deleted] = await Promise.all([
        db.select().from(schema.users).orderBy(asc(schema.users.createdAt)),
        db.select().from(schema.revisions),
        db.select().from(schema.articles).where(eq(schema.articles.status, "deleted"))
          .orderBy(desc(schema.articles.updatedAt)),
      ]);
      const edits = new Map<string, number>();
      for (const r of revisions) edits.set(r.editorId, (edits.get(r.editorId) ?? 0) + 1);
      return {
        users: users.map((u) => ({
          id: u.publicId ?? "desconhecido", displayName: u.displayName, role: u.role, blocked: u.blocked,
          edits: edits.get(u.id) ?? 0, memberSince: u.createdAt.toISOString(),
        })),
        deleted: deleted.map(articleCard),
        myRole: role,
      };
    },
  }),

  setUserRole: defineAction({
    description: "Altera o cargo de um colaborador (administrador concede editor/revisor; burocrata concede qualquer cargo).",
    request: z.object({ userId: z.string().trim().min(1).max(200), role: roleSchema }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { user: me, role: myRole } = await requireRole(ctx, "administrador");
      const target = await findUserByPublicId(ctx, args.userId);
      if (target && target.id === me.id) throw new Error("Você não pode alterar o próprio cargo.");
      if (!target) throw new Error("Colaborador não encontrado.");
      if (myRole !== "burocrata") {
        if (ROLE_RANK[args.role] >= ROLE_RANK.administrador) {
          throw new Error("Só um burocrata pode conceder cargos de administrador ou burocrata.");
        }
        if (ROLE_RANK[target.role] >= ROLE_RANK.administrador) {
          throw new Error("Você não pode alterar o cargo de um administrador ou burocrata.");
        }
      }
      await ctx.db<typeof schema>().update(schema.users)
        .set({ role: args.role, updatedAt: new Date() })
        .where(eq(schema.users.id, target.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setUserBlocked: defineAction({
    description: "Bloqueia ou desbloqueia um colaborador (administrador ou superior).",
    request: z.object({ userId: z.string().trim().min(1).max(200), blocked: z.boolean() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { user: me } = await requireRole(ctx, "administrador");
      const target = await findUserByPublicId(ctx, args.userId);
      if (target && target.id === me.id) throw new Error("Você não pode bloquear a si mesmo.");
      if (!target) throw new Error("Colaborador não encontrado.");
      if (target.role === "burocrata") throw new Error("Burocratas não podem ser bloqueados.");
      await ctx.db<typeof schema>().update(schema.users)
        .set({ blocked: args.blocked, updatedAt: new Date() })
        .where(eq(schema.users.id, target.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setProtection: defineAction({
    description: "Define a proteção de um artigo: aberta, semiprotegida (revisor+) ou protegida (administrador+).",
    request: z.object({
      slug: z.string().trim().min(1).max(120),
      protection: z.enum(["open", "semi", "full"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { role } = await requireRole(ctx, "revisor");
      if (args.protection === "full" && ROLE_RANK[role] < ROLE_RANK.administrador) {
        throw new Error("Proteção total exige cargo de administrador.");
      }
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      if (!article) throw new Error("Artigo não encontrado.");
      if (article.protection === "full" && ROLE_RANK[role] < ROLE_RANK.administrador) {
        throw new Error("Este artigo está protegido: só administradores podem alterar a proteção dele.");
      }
      await db.update(schema.articles).set({ protection: args.protection })
        .where(eq(schema.articles.id, article.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setArticleStatus: defineAction({
    description: "Exclui ou restaura um artigo (administrador ou superior). O histórico é preservado.",
    request: z.object({
      slug: z.string().trim().min(1).max(120),
      status: z.enum(["published", "deleted"]),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      await requireRole(ctx, "administrador");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.articles)
        .where(eq(schema.articles.slug, args.slug)).limit(1);
      const article = rows[0];
      if (!article) throw new Error("Artigo não encontrado.");
      await db.update(schema.articles)
        .set({ status: args.status, updatedAt: new Date() })
        .where(eq(schema.articles.id, article.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  // ---- Códigos temporários de convite ----

  createInviteCode: defineAction({
    description: "Gera um código temporário de convite com validade, limite de usos e cargo concedido (administrador ou superior; cargos de administrador/burocrata só por burocrata). O código completo é retornado uma única vez.",
    request: z.object({
      role: roleSchema,
      expiresInHours: z.number().int().min(1).max(720),
      maxUses: z.number().int().min(1).max(100),
      note: z.string().trim().max(120).default(""),
    }),
    response: z.object({
      code: z.string(), prefix: z.string(), role: roleSchema,
      maxUses: z.number(), expiresAt: z.string(),
    }),
    async handler(ctx, args) {
      const { user, role: myRole } = await requireRole(ctx, "administrador");
      if (ROLE_RANK[args.role] >= ROLE_RANK.administrador && myRole !== "burocrata") {
        throw new Error("Só um burocrata pode gerar códigos que concedem administrador ou burocrata.");
      }
      const code = newInviteCode();
      const prefix = code.slice(0, 14);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + args.expiresInHours * 3600 * 1000);
      await ctx.db<typeof schema>().insert(schema.inviteCodes).values({
        codeHash: await sha256Hex(code), prefix, role: args.role, note: args.note,
        maxUses: args.maxUses, usesCount: 0,
        createdBy: user.id, createdByName: user.displayName,
        createdAt: now, expiresAt,
      });
      ctx.invalidateQueries();
      return { code, prefix, role: args.role, maxUses: args.maxUses, expiresAt: expiresAt.toISOString() };
    },
  }),

  listInviteCodes: defineAction({
    description: "Lista os códigos de convite (só prefixo, nunca o valor completo), com status, quem gerou e quem usou (administrador ou superior).",
    request: z.object({}),
    response: z.object({ codes: z.array(inviteCodeSchema), myRole: roleSchema }),
    async handler(ctx) {
      const { role: myRole } = await requireRole(ctx, "administrador");
      const db = ctx.db<typeof schema>();
      const [codes, uses] = await Promise.all([
        db.select().from(schema.inviteCodes).orderBy(desc(schema.inviteCodes.id)).limit(200),
        db.select().from(schema.inviteCodeUses).orderBy(asc(schema.inviteCodeUses.id)),
      ]);
      const usesByCode = new Map<number, { userName: string; usedAt: string }[]>();
      for (const u of uses) {
        const list = usesByCode.get(u.codeId) ?? [];
        list.push({ userName: u.userName, usedAt: u.usedAt.toISOString() });
        usesByCode.set(u.codeId, list);
      }
      return {
        myRole,
        codes: codes.map((c) => ({
          id: c.id, prefix: c.prefix, role: c.role, note: c.note,
          maxUses: c.maxUses, usesCount: c.usesCount, status: inviteStatus(c),
          createdByName: c.createdByName, createdAt: c.createdAt.toISOString(),
          expiresAt: c.expiresAt.toISOString(),
          revokedByName: c.revokedByName, revokedAt: c.revokedAt?.toISOString() ?? null,
          uses: usesByCode.get(c.id) ?? [],
        })),
      };
    },
  }),

  revokeInviteCode: defineAction({
    description: "Revoga um código de convite a qualquer momento (administrador ou superior; códigos de administrador/burocrata só por burocrata).",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const { user, role: myRole } = await requireRole(ctx, "administrador");
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.inviteCodes)
        .where(eq(schema.inviteCodes.id, args.id)).limit(1);
      const code = rows[0];
      if (!code) throw new Error("Código não encontrado.");
      if (code.revokedAt) throw new Error("Este código já foi revogado.");
      if (ROLE_RANK[code.role] >= ROLE_RANK.administrador && myRole !== "burocrata") {
        throw new Error("Só um burocrata pode revogar códigos que concedem administrador ou burocrata.");
      }
      await db.update(schema.inviteCodes)
        .set({ revokedAt: new Date(), revokedByName: user.displayName })
        .where(eq(schema.inviteCodes.id, code.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  redeemInviteCode: defineAction({
    description: "Resgata um código de convite e recebe o cargo que ele concede (sem rebaixar quem já tem cargo igual ou superior).",
    request: z.object({ code: z.string().trim().min(1).max(200) }),
    response: z.object({ role: roleSchema }),
    async handler(ctx, args) {
      const { user, role: myRole } = await requireContributor(ctx);
      const db = ctx.db<typeof schema>();
      const clean = args.code.replace(/\s+/g, "");
      const rows = await db.select().from(schema.inviteCodes)
        .where(eq(schema.inviteCodes.codeHash, await sha256Hex(clean))).limit(1);
      const code = rows[0];
      if (!code || inviteStatus(code) !== "ativo") {
        throw new Error("Código de convite inválido, expirado, revogado ou já esgotado.");
      }
      if (ROLE_RANK[code.role] <= ROLE_RANK[myRole]) {
        throw new Error("Seu cargo atual já é igual ou superior ao que este código concede — ele não foi consumido.");
      }
      const prior = await db.select().from(schema.inviteCodeUses)
        .where(eq(schema.inviteCodeUses.codeId, code.id));
      if (prior.some((u) => u.userId === user.id)) {
        throw new Error("Você já usou este código.");
      }
      await db.insert(schema.inviteCodeUses).values({
        codeId: code.id, userId: user.id, userName: user.displayName,
      });
      await db.update(schema.inviteCodes)
        .set({ usesCount: code.usesCount + 1 })
        .where(eq(schema.inviteCodes.id, code.id));
      await db.update(schema.users)
        .set({ role: code.role, updatedAt: new Date() })
        .where(eq(schema.users.id, user.id));
      ctx.invalidateQueries();
      return { role: code.role };
    },
  }),
} satisfies ActionsModule;
