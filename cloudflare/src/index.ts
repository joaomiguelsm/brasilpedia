// Brasilpédia — Worker da Cloudflare (plano gratuito).
//
// Hospedagem: Workers + Static Assets (interface em cloudflare/dist).
// Banco: D1 `livrepedia`. Imagens: R2 `livrepedia-media`.
// Login seguro próprio: e-mail + senha com hash PBKDF2-SHA256 (salt por
// usuário), sessões opacas com hash no D1 e cookie HttpOnly/Secure/SameSite,
// limite de tentativas, Turnstile opcional e proteção CSRF por Origin.
// O e-mail nunca é exibido; contribuidores assinam com pseudônimo.
//
// A interface fala o mesmo protocolo de ações do espaço Muse:
//   POST /actions { action, args }  ->  { data } | { error }
// e os endpoints de conta/mídia:
//   POST /api/auth/register|login|logout|change-password|forgot-password|reset-password
//   POST /api/media (multipart)     GET /media/<chave>

export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  ASSETS: Fetcher;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET?: string;
  BOOTSTRAP_TOKEN?: string;
  // Envio de e-mail gratuito (esqueci minha senha): Resend ou Brevo.
  RESEND_API_KEY?: string;
  BREVO_API_KEY?: string;
  EMAIL_FROM?: string;
  EMAIL_FROM_NAME?: string;
}

type Role = "editor" | "revisor" | "administrador" | "burocrata";
const ROLE_RANK: Record<Role, number> = { editor: 1, revisor: 2, administrador: 3, burocrata: 4 };
const SESSION_COOKIE = "livrepedia_session";
const SESSION_DAYS = 30;
// 100 mil é o máximo de iterações PBKDF2 que o WebCrypto do Workers aceita.
const PBKDF2_ITERATIONS = 100_000;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const USER_MEDIA_QUOTA = 200 * 1024 * 1024; // 200 MB por colaborador
const TOTAL_MEDIA_QUOTA = 9 * 1024 * 1024 * 1024; // margem sob os 10 GB gratuitos do R2
const IMAGE_TYPES: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
};

interface UserRow {
  id: string; public_id: string | null; email: string | null;
  password_hash: string | null; password_salt: string | null;
  password_iterations: number | null;
  display_name: string; bio: string; role: Role; blocked: number;
  profile_public: number; show_contributions: number;
  created_at: number; updated_at: number;
}
interface ArticleRow {
  id: number; slug: string; title: string; summary: string; category: string;
  tags: string; content: string; status: "published" | "deleted";
  protection: "open" | "semi" | "full"; created_by: string; updated_by: string;
  created_at: number; updated_at: number;
}

class ApiError extends Error {
  status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

// ---------- utilidades ----------

const enc = new TextEncoder();
function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}
function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return b64(buf).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
/**
 * Normaliza um código de fundação para comparação: ignora maiúsculas,
 * hífens, espaços, aspas/crases de um copiar-colar, hífens tipográficos
 * (–, —) e caracteres invisíveis (zero-width, BOM). O código é gerado sem
 * caracteres ambíguos (0/O, 1/l/I), então digitar à mão ou colar de outro
 * aparelho não pode invalidá-lo por formatação. Só vale para o código de
 * fundação; códigos de convite continuam exatos (hash no D1).
 */
function normalizeFoundationCode(s: string): string {
  return s
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[`"'“”‘’]/g, "")
    .replace(/[\s\-_]+/g, "")
    .toLowerCase();
}
async function hashPassword(password: string, saltB64: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: unb64(saltB64), iterations }, key, 256,
  );
  return b64(new Uint8Array(bits));
}
function slugify(title: string): string {
  return title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "artigo";
}
function normalize(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}
function normalizePseudonym(s: string): string {
  return normalize(s.trim()).replace(/\s+/g, " ");
}
/** Pseudônimos são únicos (sem diferenciar maiúsculas/acentos). */
async function pseudonymTaken(
  env: Env, displayName: string, excludeUserId?: string,
): Promise<boolean> {
  const { results } = await env.DB.prepare("SELECT id, display_name FROM users")
    .all<{ id: string; display_name: string }>();
  const wanted = normalizePseudonym(displayName);
  return results.some((u) => u.id !== excludeUserId
    && normalizePseudonym(u.display_name) === wanted);
}
async function pseudonymSuggestion(env: Env, displayName: string, excludeUserId?: string): Promise<string | null> {
  for (let i = 0; i < 40; i++) {
    const n = i < 25 ? 10 + Math.floor(Math.random() * 9990) : i - 23;
    const suffix = `_${n}`;
    const candidate = `${displayName.slice(0, 40 - suffix.length)}${suffix}`;
    if (!(await pseudonymTaken(env, candidate, excludeUserId))) return candidate;
  }
  return null;
}
// ---- Códigos temporários de convite ----
// Administradores geram códigos de editor/revisor; burocratas, de qualquer
// cargo. Só o SHA-256 do código fica no D1 — o valor completo é mostrado
// uma única vez, na criação, e a listagem mostra só o prefixo. O código de
// fundação (segredo BOOTSTRAP_TOKEN) continua valendo para o primeiro
// burocrata; depois disso, os códigos do painel são o caminho normal.

interface InviteCodeRow {
  id: number; code_hash: string; prefix: string; role: Role; note: string;
  max_uses: number; uses_count: number;
  created_by: string; created_by_name: string;
  created_at: number; expires_at: number;
  revoked_at: number | null; revoked_by_name: string | null;
}

function newInviteCode(): string {
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  return `convite-${[...buf].map((b) => chars[b % chars.length]).join("")}`;
}

function inviteStatus(c: InviteCodeRow, now = Date.now()): "ativo" | "expirado" | "revogado" | "esgotado" {
  if (c.revoked_at) return "revogado";
  if (c.expires_at <= now) return "expirado";
  if (c.uses_count >= c.max_uses) return "esgotado";
  return "ativo";
}

async function inviteByCode(env: Env, code: string): Promise<InviteCodeRow | null> {
  return await env.DB.prepare("SELECT * FROM invite_codes WHERE code_hash = ?")
    .bind(await sha256Hex(code)).first<InviteCodeRow>() ?? null;
}

/**
 * Consome um uso do código de forma atômica (só se continua ativo) e
 * registra quem usou. Retorna false se o código deixou de valer.
 */
async function claimInviteUse(
  env: Env, codeId: number, userId: string, userName: string,
): Promise<boolean> {
  const now = Date.now();
  const claimed = await env.DB.prepare(
    `UPDATE invite_codes SET uses_count = uses_count + 1
     WHERE id = ? AND revoked_at IS NULL AND expires_at > ? AND uses_count < max_uses`,
  ).bind(codeId, now).run();
  if (!claimed.meta.changes) return false;
  await env.DB.prepare(
    "INSERT INTO invite_code_uses (code_id, user_id, user_name, used_at) VALUES (?, ?, ?, ?)",
  ).bind(codeId, userId, userName, now).run();
  return true;
}

function newPublicId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const buf = new Uint8Array(12);
  crypto.getRandomValues(buf);
  return "u-" + [...buf].map((b) => chars[b % chars.length]).join("");
}
function str(v: unknown, max: number): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}
function articleCard(a: ArticleRow) {
  return {
    id: a.id, slug: a.slug, title: a.title, summary: a.summary, category: a.category,
    tags: a.tags, protection: a.protection, status: a.status,
    updatedAt: new Date(a.updated_at).toISOString(),
    createdAt: new Date(a.created_at).toISOString(),
  };
}
function meOf(user: UserRow | null) {
  if (!user) return null;
  return {
    id: user.public_id ?? "", displayName: user.display_name, bio: user.bio,
    role: user.role, blocked: !!user.blocked, profilePublic: !!user.profile_public,
    showContributions: !!user.show_contributions, isOwner: user.role === "burocrata",
    registered: true,
  };
}

// ---------- sessão / autenticação ----------

function sessionCookie(token: string, maxAge: number): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}
async function currentUser(env: Env, req: Request): Promise<UserRow | null> {
  const cookie = req.headers.get("cookie") ?? "";
  const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(cookie);
  if (!match?.[1]) return null;
  const tokenHash = await sha256Hex(match[1]);
  const row = await env.DB.prepare(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
  ).bind(tokenHash, Date.now()).first<UserRow>();
  return row ?? null;
}
async function startSession(env: Env, userId: string): Promise<string> {
  const token = randomToken();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256Hex(token), userId, now, now + SESSION_DAYS * 24 * 3600 * 1000).run();
  return sessionCookie(token, SESSION_DAYS * 24 * 3600);
}
async function rateLimit(env: Env, bucket: string, limit: number, windowMs: number): Promise<void> {
  const now = Date.now();
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM auth_attempts WHERE bucket = ? AND created_at > ?",
  ).bind(bucket, now - windowMs).first<{ n: number }>();
  if ((row?.n ?? 0) >= limit) {
    throw new ApiError("Muitas tentativas. Aguarde alguns minutos e tente de novo.", 429);
  }
  await env.DB.prepare("INSERT INTO auth_attempts (bucket, created_at) VALUES (?, ?)").bind(bucket, now).run();
  // Limpeza ocasional das tentativas antigas.
  if (Math.random() < 0.02) {
    await env.DB.prepare("DELETE FROM auth_attempts WHERE created_at < ?").bind(now - 24 * 3600 * 1000).run();
  }
}
async function verifyTurnstile(env: Env, req: Request, token: unknown): Promise<void> {
  if (!env.TURNSTILE_SECRET) return; // Turnstile é opcional (sem chave, sem verificação)
  if (typeof token !== "string" || !token) {
    throw new ApiError("Complete a verificação anti-robô e tente de novo.");
  }
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET);
  form.append("response", token);
  const ip = req.headers.get("cf-connecting-ip");
  if (ip) form.append("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
    method: "POST", body: form,
  });
  const data = await res.json<{ success: boolean; "error-codes"?: string[] }>()
    .catch(() => ({ success: false, "error-codes": ["siteverify-unreachable"] }));
  if (!data.success) {
    const codes = data["error-codes"] ?? [];
    // Só os códigos (nunca o token/segredo) vão para o log, para diagnóstico.
    console.error("Turnstile recusou a verificação:", codes.join(",") || "sem código");
    if (codes.includes("timeout-or-duplicate")) {
      throw new ApiError("A verificação anti-robô expirou ou já foi usada. Refaça a verificação abaixo e tente de novo.");
    }
    throw new ApiError("A verificação anti-robô falhou. Refaça a verificação abaixo e tente de novo.");
  }
}
function checkOrigin(req: Request): void {
  // CSRF: navegadores enviam Origin em POST; se vier de outro site, recusa.
  // (O cookie SameSite=Lax já bloqueia o envio em POST cross-site.)
  const origin = req.headers.get("origin");
  if (origin) {
    const host = new URL(req.url).host;
    let originHost = "";
    try { originHost = new URL(origin).host; } catch { /* origem inválida */ }
    if (originHost !== host) throw new ApiError("Origem não permitida.", 403);
  }
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new ApiError("Origem não permitida.", 403);
  }
}
function validateEmailPassword(email: string, password: string): void {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw new ApiError("Informe um e-mail válido.");
  }
  if (password.length < 10 || password.length > 200) {
    throw new ApiError("A senha precisa ter entre 10 e 200 caracteres.");
  }
}

async function handleAuth(env: Env, req: Request, path: string): Promise<Response> {
  checkOrigin(req);
  const body = await req.json<Record<string, unknown>>().catch(() => ({} as Record<string, unknown>));
  const ip = req.headers.get("cf-connecting-ip") ?? "desconhecido";

  if (path === "/api/auth/register") {
    const email = str(body.email, 254).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    const passwordConfirm = typeof body.passwordConfirm === "string" ? body.passwordConfirm : "";
    const rawDisplayName = typeof body.displayName === "string" ? body.displayName.trim() : "";
    const displayName = rawDisplayName.slice(0, 40);
    validateEmailPassword(email, password);
    // Confirmação de senha conferida no servidor também, ANTES do Turnstile:
    // erro de digitação não pode consumir o token anti-robô (uso único).
    if (password !== passwordConfirm) {
      throw new ApiError("As senhas não coincidem. Confira os dois campos e tente de novo.");
    }
    if (rawDisplayName.length > 40) throw new ApiError("O pseudônimo pode ter no máximo 40 caracteres.");
    if (displayName.length < 2) throw new ApiError("Escolha um pseudônimo com pelo menos 2 caracteres.");
    await rateLimit(env, `register:${ip}`, 10, 3600 * 1000);
    // Validações baratas ANTES do Turnstile: o token é de uso único, então
    // consumi-lo e só depois recusar por e-mail/código/pseudônimo faria a
    // nova tentativa falhar na verificação anti-robô (timeout-or-duplicate).
    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
    if (existing) throw new ApiError("Já existe uma conta com esse e-mail. Tente entrar.");
    if (await pseudonymTaken(env, displayName)) {
      const suggestion = await pseudonymSuggestion(env, displayName);
      throw new ApiError(
        `Esse pseudônimo já está em uso.${suggestion ? ` Que tal ${suggestion}?` : " Gere outro no botão “Gerar pseudônimo”."}`,
      );
    }
    // Código de fundação (primeira conta de burocrata, segredo do Worker) ou
    // código temporário de convite (painel de administração, concede o cargo
    // escolhido). Validados ANTES do Turnstile, mas o uso do convite só é
    // consumido DEPOIS dele: falhar no anti-robô não queima o código.
    let role: Role = "editor";
    let invite: InviteCodeRow | null = null;
    // Remove qualquer espaço (inclusive quebras de linha de um copiar-colar):
    // o código nunca contém espaços, e um espaço no meio o invalidaria.
    const bootstrap = typeof body.bootstrapToken === "string" ? body.bootstrapToken.replace(/\s+/g, "") : "";
    if (bootstrap) {
      // Fundação: comparação normalizada (sem diferenciar maiúsculas,
      // hífens ou espaços) contra o segredo também normalizado.
      const foundationSecret = env.BOOTSTRAP_TOKEN
        ? normalizeFoundationCode(env.BOOTSTRAP_TOKEN) : "";
      const foundationMatch = !!foundationSecret
        && timingSafeEqual(normalizeFoundationCode(bootstrap), foundationSecret);
      if (foundationMatch) {
        const anyBurocrata = await env.DB.prepare(
          "SELECT id FROM users WHERE role = 'burocrata' LIMIT 1",
        ).first();
        if (anyBurocrata) {
          // Só a razão vai para o log, nunca o código digitado.
          console.error("Cadastro recusado: código de fundação correto, mas já existe burocrata.");
          throw new ApiError(
            "Esse código de fundação já foi utilizado: a wiki já tem um burocrata. "
            + "Peça um código de convite temporário à administração.",
          );
        }
        role = "burocrata";
      } else {
        invite = await inviteByCode(env, bootstrap);
        if (!invite || inviteStatus(invite) !== "ativo") {
          const isInvite = /^convite-/i.test(bootstrap);
          // Razão + formato (prefixo/tamanho), sem expor o código no log.
          console.error(
            `Cadastro recusado: código ${isInvite ? "de convite" : "de fundação"} não confere`
            + ` (tamanho ${bootstrap.length}, segredo de fundação ${foundationSecret ? "presente" : "ausente"}).`,
          );
          throw new ApiError(isInvite
            ? "Código de convite inválido, expirado, revogado ou já esgotado. Confira se copiou o código inteiro."
            : "Código de fundação não confere. Confira se é o código mais recente (códigos antigos são revogados) "
              + "e se copiou inteiro — maiúsculas, hífens e espaços não importam.");
        }
        role = invite.role;
      }
    }
    await verifyTurnstile(env, req, body.turnstileToken);
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const hash = await hashPassword(password, salt, PBKDF2_ITERATIONS);
    const now = Date.now();
    const id = `user:${randomToken(18)}`;
    if (invite && !(await claimInviteUse(env, invite.id, id, displayName))) {
      throw new ApiError("Código de convite inválido, expirado, revogado ou já esgotado.");
    }
    try {
      await env.DB.prepare(
        `INSERT INTO users (id, public_id, email, password_hash, password_salt, password_iterations,
           display_name, bio, role, blocked, profile_public, show_contributions, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, 0, 1, 1, ?, ?)`,
      ).bind(id, newPublicId(), email, hash, salt, PBKDF2_ITERATIONS, displayName, role, now, now).run();
    } catch (e) {
      if (invite) {
        await env.DB.batch([
          env.DB.prepare("DELETE FROM invite_code_uses WHERE code_id = ? AND user_id = ?").bind(invite.id, id),
          env.DB.prepare("UPDATE invite_codes SET uses_count = MAX(0, uses_count - 1) WHERE id = ?").bind(invite.id),
        ]);
      }
      throw e;
    }
    const cookie = await startSession(env, id);
    return json({ ok: true }, 200, { "set-cookie": cookie });
  }

  if (path === "/api/auth/login") {
    const email = str(body.email, 254).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    if (!email || !password) throw new ApiError("Informe e-mail e senha.");
    await rateLimit(env, `login:${ip}`, 30, 15 * 60 * 1000);
    await rateLimit(env, `login-email:${email}`, 10, 15 * 60 * 1000);
    await verifyTurnstile(env, req, body.turnstileToken);
    const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
    // Hash fictício quando a conta não existe: mesmo tempo de resposta.
    const salt = user?.password_salt ?? b64(new Uint8Array(16));
    const iterations = user?.password_iterations ?? PBKDF2_ITERATIONS;
    const hash = await hashPassword(password, salt, iterations);
    if (!user || !user.password_hash || !timingSafeEqual(hash, user.password_hash)) {
      throw new ApiError("E-mail ou senha incorretos.", 401);
    }
    if (user.blocked) throw new ApiError("Sua conta está bloqueada pela administração.", 403);
    const cookie = await startSession(env, user.id);
    return json({ ok: true }, 200, { "set-cookie": cookie });
  }

  if (path === "/api/auth/logout") {
    const cookie = req.headers.get("cookie") ?? "";
    const match = new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`).exec(cookie);
    if (match?.[1]) {
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
        .bind(await sha256Hex(match[1])).run();
    }
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  if (path === "/api/auth/change-password") {
    const user = await currentUser(env, req);
    if (!user) throw new ApiError("Entre na sua conta para trocar a senha.", 401);
    const current = typeof body.currentPassword === "string" ? body.currentPassword : "";
    const next = typeof body.newPassword === "string" ? body.newPassword : "";
    if (next.length < 10 || next.length > 200) {
      throw new ApiError("A nova senha precisa ter entre 10 e 200 caracteres.");
    }
    if (typeof body.passwordConfirm === "string" && body.passwordConfirm !== next) {
      throw new ApiError("As senhas novas não coincidem. Confira os dois campos.");
    }
    await rateLimit(env, `change-password:${user.id}`, 10, 3600 * 1000);
    const hash = await hashPassword(current, user.password_salt ?? b64(new Uint8Array(16)),
      user.password_iterations ?? PBKDF2_ITERATIONS);
    if (!user.password_hash || !timingSafeEqual(hash, user.password_hash)) {
      throw new ApiError("A senha atual está incorreta.", 401);
    }
    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const newHash = await hashPassword(next, salt, PBKDF2_ITERATIONS);
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = ? WHERE id = ?")
        .bind(newHash, salt, PBKDF2_ITERATIONS, Date.now(), user.id),
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
    ]);
    const cookie = await startSession(env, user.id);
    return json({ ok: true }, 200, { "set-cookie": cookie });
  }

  if (path === "/api/auth/forgot-password") {
    if ((!env.RESEND_API_KEY && !env.BREVO_API_KEY) || !env.EMAIL_FROM) {
      throw new ApiError(
        "A recuperação de senha por e-mail ainda não está configurada neste servidor. Peça ajuda à administração.",
        503,
      );
    }
    const email = str(body.email, 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      throw new ApiError("Informe um e-mail válido.");
    }
    await rateLimit(env, `forgot:${ip}`, 10, 3600 * 1000);
    await rateLimit(env, `forgot-email:${email}`, 5, 3600 * 1000);
    await verifyTurnstile(env, req, body.turnstileToken);

    const genericMessage =
      "Se existir uma conta com esse e-mail, enviamos um link para redefinir a senha. Confira também a caixa de spam.";
    const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first<UserRow>();
    if (!user || user.blocked) {
      return json({ ok: true, message: genericMessage });
    }

    const token = randomToken(32);
    const now = Date.now();
    const expiresAt = now + 60 * 60 * 1000; // 1 hora
    await env.DB.batch([
      env.DB.prepare("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
        .bind(now, user.id),
      env.DB.prepare(
        "INSERT INTO password_resets (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
      ).bind(await sha256Hex(token), user.id, now, expiresAt),
    ]);
    if (Math.random() < 0.05) {
      await env.DB.prepare("DELETE FROM password_resets WHERE expires_at < ?")
        .bind(now - 24 * 3600 * 1000).run();
    }

    const origin = new URL(req.url).origin;
    const resetUrl = `${origin}/?reset=${encodeURIComponent(token)}`;
    const sent = await sendPasswordResetEmail(env, email, user.display_name, resetUrl);
    if (!sent) {
      // Remove o token que não chegou a ser enviado para não deixar registro morto.
      await env.DB.prepare("DELETE FROM password_resets WHERE token_hash = ?")
        .bind(await sha256Hex(token)).run();
    }
    return json({ ok: true, message: genericMessage });
  }

  if (path === "/api/auth/reset-password") {
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const next = typeof body.newPassword === "string" ? body.newPassword : "";
    const confirm = typeof body.passwordConfirm === "string" ? body.passwordConfirm : "";
    if (!token || token.length > 200) {
      throw new ApiError("Este link de redefinição é inválido ou expirou. Peça um novo link.", 400);
    }
    if (next.length < 10 || next.length > 200) {
      throw new ApiError("A nova senha precisa ter entre 10 e 200 caracteres.");
    }
    if (next !== confirm) {
      throw new ApiError("As senhas não coincidem. Confira os dois campos e tente de novo.");
    }
    await rateLimit(env, `reset:${ip}`, 15, 15 * 60 * 1000);

    const now = Date.now();
    const tokenHash = await sha256Hex(token);
    const row = await env.DB.prepare(
      "SELECT id, user_id FROM password_resets WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?",
    ).bind(tokenHash, now).first<{ id: number; user_id: string }>();
    if (!row) {
      throw new ApiError("Este link de redefinição é inválido ou expirou. Peça um novo link.", 400);
    }

    const claimed = await env.DB.prepare(
      "UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?",
    ).bind(now, row.id, now).run();
    if (!claimed.meta.changes) {
      throw new ApiError("Este link de redefinição já foi usado ou expirou. Peça um novo link.", 400);
    }

    const user = await env.DB.prepare("SELECT id, blocked FROM users WHERE id = ?")
      .bind(row.user_id).first<{ id: string; blocked: number }>();
    if (!user || user.blocked) {
      throw new ApiError("Não foi possível redefinir a senha desta conta.", 403);
    }

    const salt = b64(crypto.getRandomValues(new Uint8Array(16)));
    const newHash = await hashPassword(next, salt, PBKDF2_ITERATIONS);
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE users SET password_hash = ?, password_salt = ?, password_iterations = ?, updated_at = ? WHERE id = ?",
      ).bind(newHash, salt, PBKDF2_ITERATIONS, now, user.id),
      env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
      env.DB.prepare("UPDATE password_resets SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
        .bind(now, user.id),
    ]);
    return json({ ok: true });
  }

  throw new ApiError("Rota não encontrada.", 404);
}

/**
 * Envia o e-mail de redefinição usando Resend ou Brevo (ambos com plano gratuito
 * e API HTTP compatível com Cloudflare Workers). Retorna false sem vazar segredos
 * ou o token caso o provedor recuse o envio.
 */
async function sendPasswordResetEmail(
  env: Env, toEmail: string, displayName: string, resetUrl: string,
): Promise<boolean> {
  const fromEmail = env.EMAIL_FROM ?? "";
  const fromName = env.EMAIL_FROM_NAME?.trim() || "Brasilpédia";
  const subject = "Redefinir sua senha na Brasilpédia";
  const text = [
    `Olá, ${displayName}!`,
    "",
    "Recebemos um pedido para redefinir a senha da sua conta na Brasilpédia.",
    "Abra o link abaixo para escolher uma nova senha (ele vale por 1 hora e só pode ser usado uma vez):",
    "",
    resetUrl,
    "",
    "Se você não pediu isso, pode ignorar este e-mail — sua senha continua igual.",
  ].join("\n");
  const safeName = displayName.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] ?? ch));
  const safeUrl = resetUrl.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch] ?? ch));
  const html = `<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,-apple-system,sans-serif;color:#202122;line-height:1.5;max-width:520px;margin:0 auto;padding:24px;">
<h2 style="font-family:Georgia,serif;font-weight:400;margin:0 0 16px;">Brasil<span style="color:#3366cc;">pédia</span></h2>
<p>Olá, <strong>${safeName}</strong>!</p>
<p>Recebemos um pedido para redefinir a senha da sua conta. Clique no botão abaixo para escolher uma nova senha:</p>
<p style="margin:24px 0;"><a href="${safeUrl}" style="background:#3366cc;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:3px;display:inline-block;font-weight:600;">Redefinir minha senha</a></p>
<p style="font-size:13px;color:#54595d;">Ou copie e cole este link no navegador:<br><a href="${safeUrl}" style="color:#3366cc;word-break:break-all;">${safeUrl}</a></p>
<p style="font-size:13px;color:#54595d;">Este link expira em <strong>1 hora</strong> e só pode ser usado uma vez. Se você não pediu isso, ignore este e-mail — sua senha continua igual.</p>
</body></html>`;

  try {
    if (env.RESEND_API_KEY) {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.RESEND_API_KEY}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          from: `${fromName} <${fromEmail}>`,
          to: [toEmail],
          subject,
          text,
          html,
        }),
      });
      if (!res.ok) {
        console.error(`Falha ao enviar e-mail via Resend: HTTP ${res.status}`);
        return false;
      }
      return true;
    }
    if (env.BREVO_API_KEY) {
      const res = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          "api-key": env.BREVO_API_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sender: { name: fromName, email: fromEmail },
          to: [{ email: toEmail, name: displayName }],
          subject,
          textContent: text,
          htmlContent: html,
        }),
      });
      if (!res.ok) {
        console.error(`Falha ao enviar e-mail via Brevo: HTTP ${res.status}`);
        return false;
      }
      return true;
    }
    return false;
  } catch (e) {
    console.error("Erro ao enviar e-mail de redefinição:", e instanceof Error ? e.name : String(e));
    return false;
  }
}

// ---------- ações da wiki (mesmo contrato do espaço Muse) ----------

function requireUser(user: UserRow | null): UserRow {
  if (!user) throw new ApiError("Entre ou crie uma conta gratuita para contribuir.", 401);
  if (user.blocked) throw new ApiError("Sua conta de colaborador está bloqueada pela administração.", 403);
  return user;
}
function requireRole(user: UserRow | null, min: Role): UserRow {
  const u = requireUser(user);
  if (ROLE_RANK[u.role] < ROLE_RANK[min]) throw new ApiError(`Esta ação exige o cargo de ${min} ou superior.`, 403);
  return u;
}
async function publishedArticles(env: Env): Promise<ArticleRow[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM articles WHERE status = 'published' ORDER BY updated_at DESC",
  ).all<ArticleRow>();
  return results;
}
async function articleBySlug(env: Env, slug: string): Promise<ArticleRow | null> {
  return await env.DB.prepare("SELECT * FROM articles WHERE slug = ?").bind(slug).first<ArticleRow>() ?? null;
}
function assertVisible(user: UserRow | null, article: ArticleRow): void {
  if (article.status === "deleted" && (!user || ROLE_RANK[user.role] < ROLE_RANK.administrador)) {
    throw new ApiError("Artigo não encontrado.", 404);
  }
}
async function publicIdMap(env: Env): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare("SELECT id, public_id FROM users").all<{ id: string; public_id: string | null }>();
  return new Map(results.map((u) => [u.id, u.public_id ?? "desconhecido"]));
}
function articleInput(args: Record<string, unknown>) {
  const title = str(args.title, 160);
  const content = typeof args.content === "string" ? args.content.trim() : "";
  if (title.length < 2) throw new ApiError("O título precisa de pelo menos 2 caracteres.");
  if (content.length < 20) throw new ApiError("Escreva pelo menos um parágrafo (20 caracteres).");
  if (content.length > 60000) throw new ApiError("O artigo está longo demais (máximo de 60 mil caracteres).");
  if (args.licenseAccepted !== true) {
    throw new ApiError("Para publicar, confirme que você concorda em licenciar sua contribuição sob CC BY-SA 4.0.");
  }
  return {
    title, content,
    summary: str(args.summary, 600),
    category: str(args.category, 60) || "Geral",
    tags: str(args.tags, 300),
  };
}

type Args = Record<string, unknown>;
const actions: Record<string, (env: Env, user: UserRow | null, args: Args) => Promise<unknown>> = {
  async getHome(env, user) {
    const articles = await publishedArticles(env);
    const { results: revisions } = await env.DB.prepare(
      "SELECT id, article_id, title, editor_name, edit_summary, created_at FROM revisions ORDER BY id DESC LIMIT 200",
    ).all<{ id: number; article_id: number; title: string; editor_name: string; edit_summary: string; created_at: number }>();
    const totalRevisions = await env.DB.prepare("SELECT COUNT(*) AS n FROM revisions").first<{ n: number }>();
    const contributors = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>();
    const byId = new Map(articles.map((a) => [a.id, a]));
    const revCount = new Map<number, number>();
    for (const r of revisions) revCount.set(r.article_id, (revCount.get(r.article_id) ?? 0) + 1);
    const featured = articles.length
      ? [...articles].sort((a, b) => (revCount.get(b.id) ?? 0) - (revCount.get(a.id) ?? 0)
          || b.updated_at - a.updated_at)[0] ?? null
      : null;
    const catMap = new Map<string, number>();
    for (const a of articles) catMap.set(a.category, (catMap.get(a.category) ?? 0) + 1);
    return {
      me: meOf(user), canContribute: !!user && !user.blocked,
      authMode: "cloudflare", turnstileSiteKey: env.TURNSTILE_SITE_KEY ?? "",
      stats: {
        articles: articles.length, revisions: totalRevisions?.n ?? revisions.length,
        contributors: contributors?.n ?? 0, categories: catMap.size,
      },
      featured: featured ? articleCard(featured) : null,
      recent: articles.slice(0, 12).map(articleCard),
      recentChanges: revisions.filter((r) => byId.has(r.article_id)).slice(0, 15).map((r) => ({
        revisionId: r.id, slug: byId.get(r.article_id)?.slug ?? "", title: r.title,
        editorName: r.editor_name, editSummary: r.edit_summary,
        createdAt: new Date(r.created_at).toISOString(),
      })),
      categories: [...catMap.entries()].map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    };
  },

  async searchArticles(env, _user, args) {
    const articles = await publishedArticles(env);
    const q = normalize(str(args.query, 200));
    const category = str(args.category, 60);
    const scored = articles
      .filter((a) => !category || a.category === category)
      .map((a) => {
        if (!q) return { a, score: 0 };
        let score = -1;
        if (normalize(a.title).includes(q)) score = 3;
        else if (normalize(a.tags).includes(q) || normalize(a.category).includes(q)) score = 2;
        else if (normalize(a.summary).includes(q) || normalize(a.content).includes(q)) score = 1;
        return { a, score };
      })
      .filter((x) => x.score >= 0)
      .sort((x, y) => y.score - x.score || y.a.updated_at - x.a.updated_at);
    return { results: scored.slice(0, 60).map((x) => articleCard(x.a)) };
  },

  async getArticle(env, user, args) {
    const slug = str(args.slug, 120);
    const article = await articleBySlug(env, slug);
    const isAdmin = !!user && ROLE_RANK[user.role] >= ROLE_RANK.administrador;
    if (!article || (article.status === "deleted" && !isAdmin)) {
      return {
        found: false, article: null, contributors: [], existingSlugs: [],
        revisionCount: 0, commentCount: 0, watching: false, canEdit: false,
        me: meOf(user), canContribute: !!user && !user.blocked,
      };
    }
    const { results: revisions } = await env.DB.prepare(
      "SELECT editor_name FROM revisions WHERE article_id = ? ORDER BY id ASC",
    ).bind(article.id).all<{ editor_name: string }>();
    const commentCount = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM comments WHERE article_id = ? AND deleted = 0",
    ).bind(article.id).first<{ n: number }>();
    const all = await publishedArticles(env);
    const existing = new Set(all.map((a) => a.slug));
    const linked = [...article.content.matchAll(/\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)]
      .map((m) => slugify(m[1] ?? ""));
    let watching = false;
    if (user) {
      const w = await env.DB.prepare("SELECT id FROM watchlist WHERE user_id = ? AND article_id = ?")
        .bind(user.id, article.id).first();
      watching = !!w;
    }
    const canEdit = !!user && !user.blocked && (
      article.protection === "open" ||
      (article.protection === "semi" && ROLE_RANK[user.role] >= ROLE_RANK.revisor) ||
      (article.protection === "full" && ROLE_RANK[user.role] >= ROLE_RANK.administrador)
    );
    return {
      found: true,
      article: { ...articleCard(article), content: article.content },
      contributors: [...new Set(revisions.map((r) => r.editor_name))],
      existingSlugs: linked.filter((s) => existing.has(s)),
      revisionCount: revisions.length, commentCount: commentCount?.n ?? 0,
      watching, canEdit, me: meOf(user), canContribute: !!user && !user.blocked,
    };
  },

  async createArticle(env, user, args) {
    const u = requireUser(user);
    const input = articleInput(args);
    const slug = slugify(input.title);
    const existing = await articleBySlug(env, slug);
    if (existing?.status === "published") {
      throw new ApiError(`Já existe um artigo chamado “${existing.title}”. Abra-o e use Editar para melhorar o texto.`);
    }
    if (existing?.status === "deleted") {
      throw new ApiError("Um artigo com esse título foi excluído pela administração. Escolha outro título ou peça a restauração a um administrador.");
    }
    const now = Date.now();
    const inserted = await env.DB.prepare(
      `INSERT INTO articles (slug, title, summary, category, tags, content, status, protection,
         created_by, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'published', 'open', ?, ?, ?, ?) RETURNING id`,
    ).bind(slug, input.title, input.summary, input.category, input.tags, input.content, u.id, u.id, now, now)
      .first<{ id: number }>();
    if (!inserted) throw new ApiError("Não foi possível criar o artigo.", 500);
    await env.DB.prepare(
      `INSERT INTO revisions (article_id, editor_id, editor_name, title, summary, category, tags, content, edit_summary, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Criação do artigo', ?)`,
    ).bind(inserted.id, u.id, u.display_name, input.title, input.summary, input.category,
      input.tags, input.content, now).run();
    return { slug };
  },

  async updateArticle(env, user, args) {
    const u = requireUser(user);
    const article = await articleBySlug(env, str(args.slug, 120));
    if (!article || article.status === "deleted") throw new ApiError("Artigo não encontrado.", 404);
    if (article.protection === "semi" && ROLE_RANK[u.role] < ROLE_RANK.revisor) {
      throw new ApiError("Este artigo está semiprotegido: só revisores ou superiores podem editá-lo. Sugira a mudança na página de discussão.", 403);
    }
    if (article.protection === "full" && ROLE_RANK[u.role] < ROLE_RANK.administrador) {
      throw new ApiError("Este artigo está protegido: só administradores podem editá-lo. Sugira a mudança na página de discussão.", 403);
    }
    const input = articleInput(args);
    const newSlug = slugify(input.title);
    if (newSlug !== article.slug) {
      const clash = await articleBySlug(env, newSlug);
      if (clash) throw new ApiError(`Já existe um artigo chamado “${clash.title}”.`);
    }
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE articles SET slug = ?, title = ?, summary = ?, category = ?, tags = ?, content = ?,
           updated_by = ?, updated_at = ? WHERE id = ?`,
      ).bind(newSlug, input.title, input.summary, input.category, input.tags, input.content, u.id, now, article.id),
      env.DB.prepare(
        `INSERT INTO revisions (article_id, editor_id, editor_name, title, summary, category, tags, content, edit_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(article.id, u.id, u.display_name, input.title, input.summary, input.category,
        input.tags, input.content, str(args.editSummary, 300) || "Edição", now),
    ]);
    return { slug: newSlug };
  },

  async getHistory(env, user, args) {
    const article = await articleBySlug(env, str(args.slug, 120));
    if (!article) throw new ApiError("Artigo não encontrado.", 404);
    assertVisible(user, article);
    const pub = await publicIdMap(env);
    const { results } = await env.DB.prepare(
      "SELECT * FROM revisions WHERE article_id = ? ORDER BY id DESC",
    ).bind(article.id).all<{ id: number; editor_id: string; editor_name: string; edit_summary: string; content: string; created_at: number }>();
    return {
      title: article.title,
      revisions: results.map((r) => ({
        id: r.id, editorId: pub.get(r.editor_id) ?? "desconhecido", editorName: r.editor_name,
        editSummary: r.edit_summary, size: r.content.length,
        createdAt: new Date(r.created_at).toISOString(),
      })),
    };
  },

  async getRevision(env, user, args) {
    const revisionId = Number(args.revisionId);
    const rev = await env.DB.prepare("SELECT * FROM revisions WHERE id = ?").bind(revisionId)
      .first<{ id: number; article_id: number; title: string; summary: string; category: string; tags: string; content: string; editor_name: string; edit_summary: string; created_at: number }>();
    if (!rev) throw new ApiError("Revisão não encontrada.", 404);
    const article = await env.DB.prepare("SELECT * FROM articles WHERE id = ?").bind(rev.article_id).first<ArticleRow>();
    if (!article) throw new ApiError("Artigo não encontrado.", 404);
    assertVisible(user, article);
    const latest = await env.DB.prepare("SELECT id FROM revisions WHERE article_id = ? ORDER BY id DESC LIMIT 1")
      .bind(rev.article_id).first<{ id: number }>();
    return {
      slug: article.slug, title: rev.title, summary: rev.summary, category: rev.category,
      tags: rev.tags, content: rev.content, editorName: rev.editor_name,
      editSummary: rev.edit_summary, createdAt: new Date(rev.created_at).toISOString(),
      isCurrent: latest?.id === rev.id,
    };
  },

  async revertArticle(env, user, args) {
    const u = requireRole(user, "revisor");
    const rev = await env.DB.prepare("SELECT * FROM revisions WHERE id = ?").bind(Number(args.revisionId))
      .first<{ article_id: number; title: string; summary: string; category: string; tags: string; content: string; editor_name: string; created_at: number }>();
    if (!rev) throw new ApiError("Revisão não encontrada.", 404);
    const article = await env.DB.prepare("SELECT * FROM articles WHERE id = ?").bind(rev.article_id).first<ArticleRow>();
    if (!article || article.status === "deleted") throw new ApiError("Artigo não encontrado.", 404);
    if (article.protection === "full" && ROLE_RANK[u.role] < ROLE_RANK.administrador) {
      throw new ApiError("Este artigo está protegido: só administradores podem revertê-lo.", 403);
    }
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE articles SET title = ?, summary = ?, category = ?, tags = ?, content = ?,
           updated_by = ?, updated_at = ? WHERE id = ?`,
      ).bind(rev.title, rev.summary, rev.category, rev.tags, rev.content, u.id, now, article.id),
      env.DB.prepare(
        `INSERT INTO revisions (article_id, editor_id, editor_name, title, summary, category, tags, content, edit_summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(article.id, u.id, u.display_name, rev.title, rev.summary, rev.category, rev.tags, rev.content,
        `Reversão para a revisão de ${new Date(rev.created_at).toLocaleDateString("pt-BR")} (${rev.editor_name})`, now),
    ]);
    return { slug: article.slug };
  },

  async listComments(env, user, args) {
    const article = await articleBySlug(env, str(args.slug, 120));
    if (!article) throw new ApiError("Artigo não encontrado.", 404);
    assertVisible(user, article);
    const pub = await publicIdMap(env);
    const { results } = await env.DB.prepare(
      "SELECT * FROM comments WHERE article_id = ? ORDER BY id ASC",
    ).bind(article.id).all<{ id: number; author_id: string; author_name: string; body: string; deleted: number; created_at: number }>();
    return {
      comments: results.map((c) => ({
        id: c.id, authorId: pub.get(c.author_id) ?? "desconhecido", authorName: c.author_name,
        body: c.deleted ? "" : c.body, deleted: !!c.deleted,
        createdAt: new Date(c.created_at).toISOString(), mine: user?.id === c.author_id,
      })),
    };
  },

  async addComment(env, user, args) {
    const u = requireUser(user);
    const article = await articleBySlug(env, str(args.slug, 120));
    if (!article || article.status === "deleted") throw new ApiError("Artigo não encontrado.", 404);
    const body = typeof args.body === "string" ? args.body.trim() : "";
    if (!body || body.length > 4000) throw new ApiError("Escreva um comentário de até 4 mil caracteres.");
    if (args.licenseAccepted !== true) {
      throw new ApiError("Para publicar, confirme que você concorda em licenciar sua contribuição sob CC BY-SA 4.0.");
    }
    await env.DB.prepare(
      "INSERT INTO comments (article_id, author_id, author_name, body, deleted, created_at) VALUES (?, ?, ?, ?, 0, ?)",
    ).bind(article.id, u.id, u.display_name, body, Date.now()).run();
    return { ok: true };
  },

  async deleteComment(env, user, args) {
    const u = requireUser(user);
    const comment = await env.DB.prepare("SELECT * FROM comments WHERE id = ?").bind(Number(args.commentId))
      .first<{ id: number; author_id: string }>();
    if (!comment) throw new ApiError("Comentário não encontrado.", 404);
    if (comment.author_id !== u.id && ROLE_RANK[u.role] < ROLE_RANK.revisor) {
      throw new ApiError("Só o autor ou um revisor pode remover este comentário.", 403);
    }
    await env.DB.prepare("UPDATE comments SET deleted = 1 WHERE id = ?").bind(comment.id).run();
    return { ok: true };
  },

  async toggleWatch(env, user, args) {
    const u = requireUser(user);
    const article = await articleBySlug(env, str(args.slug, 120));
    if (!article) throw new ApiError("Artigo não encontrado.", 404);
    const existing = await env.DB.prepare("SELECT id FROM watchlist WHERE user_id = ? AND article_id = ?")
      .bind(u.id, article.id).first<{ id: number }>();
    if (existing) {
      await env.DB.prepare("DELETE FROM watchlist WHERE id = ?").bind(existing.id).run();
      return { watching: false };
    }
    await env.DB.prepare("INSERT INTO watchlist (user_id, article_id, created_at) VALUES (?, ?, ?)")
      .bind(u.id, article.id, Date.now()).run();
    return { watching: true };
  },

  async listWatchlist(env, user) {
    if (!user) return { articles: [] };
    const { results } = await env.DB.prepare(
      `SELECT a.* FROM watchlist w JOIN articles a ON a.id = w.article_id
       WHERE w.user_id = ? AND a.status = 'published' ORDER BY a.updated_at DESC`,
    ).bind(user.id).all<ArticleRow>();
    return { articles: results.map(articleCard) };
  },

  async randomArticle(env) {
    const row = await env.DB.prepare(
      "SELECT slug FROM articles WHERE status = 'published' ORDER BY RANDOM() LIMIT 1",
    ).first<{ slug: string }>();
    return { slug: row?.slug ?? null };
  },

  async checkPseudonym(env, user, args) {
    const displayName = str(args.displayName, 40);
    if (displayName.length < 2) return { available: false, suggestion: null };
    if (!(await pseudonymTaken(env, displayName, user?.id))) {
      return { available: true, suggestion: null };
    }
    return {
      available: false,
      suggestion: await pseudonymSuggestion(env, displayName, user?.id),
    };
  },

  async updateProfile(env, user, args) {
    const u = requireUser(user);
    const rawDisplayName = typeof args.displayName === "string" ? args.displayName.trim() : "";
    if (rawDisplayName.length > 40) throw new ApiError("O pseudônimo pode ter no máximo 40 caracteres.");
    const displayName = rawDisplayName;
    if (displayName.length < 2) throw new ApiError("Use pelo menos 2 caracteres no pseudônimo.");
    if (await pseudonymTaken(env, displayName, u.id)) {
      throw new ApiError("Esse pseudônimo já está em uso. Gere outro ou acrescente um número, ex.: Nome_4821.");
    }
    await env.DB.prepare(
      `UPDATE users SET display_name = ?, bio = ?, profile_public = ?, show_contributions = ?,
         updated_at = ? WHERE id = ?`,
    ).bind(displayName, str(args.bio, 500), args.profilePublic ? 1 : 0,
      args.showContributions ? 1 : 0, Date.now(), u.id).run();
    return { ok: true };
  },

  async getUserProfile(env, user, args) {
    const target = await env.DB.prepare("SELECT * FROM users WHERE public_id = ?")
      .bind(str(args.userId, 200)).first<UserRow>();
    if (!target) {
      return { found: false, displayName: "", role: "editor", bio: "", privateProfile: false, memberSince: "", contributions: [] };
    }
    const isSelf = user?.id === target.id;
    const isAdmin = !!user && ROLE_RANK[user.role] >= ROLE_RANK.administrador;
    const canSee = !!target.profile_public || isSelf || isAdmin;
    let contributions: unknown[] = [];
    if (canSee && (target.show_contributions || isSelf || isAdmin)) {
      const { results } = await env.DB.prepare(
        `SELECT r.id, r.title, r.edit_summary, r.created_at, a.slug FROM revisions r
         JOIN articles a ON a.id = r.article_id
         WHERE r.editor_id = ? AND a.status = 'published' ORDER BY r.id DESC LIMIT 50`,
      ).bind(target.id).all<{ id: number; title: string; edit_summary: string; created_at: number; slug: string }>();
      contributions = results.map((r) => ({
        revisionId: r.id, slug: r.slug, title: r.title, editSummary: r.edit_summary,
        createdAt: new Date(r.created_at).toISOString(),
      }));
    }
    return {
      found: true, displayName: target.display_name, role: target.role,
      bio: canSee ? target.bio : "", privateProfile: !canSee,
      memberSince: new Date(target.created_at).toISOString(), contributions,
    };
  },

  async adminOverview(env, user) {
    const u = requireRole(user, "administrador");
    const { results: users } = await env.DB.prepare(
      `SELECT u.public_id, u.display_name, u.role, u.blocked, u.created_at,
              (SELECT COUNT(*) FROM revisions r WHERE r.editor_id = u.id) AS edits
       FROM users u ORDER BY u.created_at ASC`,
    ).all<{ public_id: string | null; display_name: string; role: Role; blocked: number; created_at: number; edits: number }>();
    const { results: deleted } = await env.DB.prepare(
      "SELECT * FROM articles WHERE status = 'deleted' ORDER BY updated_at DESC",
    ).all<ArticleRow>();
    return {
      users: users.map((x) => ({
        id: x.public_id ?? "desconhecido", displayName: x.display_name, role: x.role,
        blocked: !!x.blocked, edits: x.edits, memberSince: new Date(x.created_at).toISOString(),
      })),
      deleted: deleted.map(articleCard),
      myRole: u.role,
    };
  },

  async setUserRole(env, user, args) {
    const me = requireRole(user, "administrador");
    const role = str(args.role, 20) as Role;
    if (!(role in ROLE_RANK)) throw new ApiError("Cargo inválido.");
    const target = await env.DB.prepare("SELECT * FROM users WHERE public_id = ?")
      .bind(str(args.userId, 200)).first<UserRow>();
    if (!target) throw new ApiError("Colaborador não encontrado.", 404);
    if (target.id === me.id) throw new ApiError("Você não pode alterar o próprio cargo.");
    if (me.role !== "burocrata") {
      if (ROLE_RANK[role] >= ROLE_RANK.administrador) {
        throw new ApiError("Só um burocrata pode conceder cargos de administrador ou burocrata.", 403);
      }
      if (ROLE_RANK[target.role] >= ROLE_RANK.administrador) {
        throw new ApiError("Você não pode alterar o cargo de um administrador ou burocrata.", 403);
      }
    }
    await env.DB.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
      .bind(role, Date.now(), target.id).run();
    return { ok: true };
  },

  async setUserBlocked(env, user, args) {
    const me = requireRole(user, "administrador");
    const target = await env.DB.prepare("SELECT * FROM users WHERE public_id = ?")
      .bind(str(args.userId, 200)).first<UserRow>();
    if (!target) throw new ApiError("Colaborador não encontrado.", 404);
    if (target.id === me.id) throw new ApiError("Você não pode bloquear a si mesmo.");
    if (target.role === "burocrata") throw new ApiError("Burocratas não podem ser bloqueados.");
    if (me.role !== "burocrata" && ROLE_RANK[target.role] >= ROLE_RANK.administrador) {
      throw new ApiError("Só um burocrata pode bloquear ou desbloquear outro administrador.", 403);
    }
    const blocked = args.blocked === true;
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET blocked = ?, updated_at = ? WHERE id = ?")
        .bind(blocked ? 1 : 0, Date.now(), target.id),
      ...(blocked
        ? [env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(target.id)]
        : []),
    ]);
    return { ok: true };
  },

  async setProtection(env, user, args) {
    const u = requireRole(user, "revisor");
    const protection = str(args.protection, 10);
    if (!["open", "semi", "full"].includes(protection)) throw new ApiError("Proteção inválida.");
    if (protection === "full" && ROLE_RANK[u.role] < ROLE_RANK.administrador) {
      throw new ApiError("Proteção total exige cargo de administrador.", 403);
    }
    const article = await articleBySlug(env, str(args.slug, 120));
    if (!article) throw new ApiError("Artigo não encontrado.", 404);
    if (article.protection === "full" && ROLE_RANK[u.role] < ROLE_RANK.administrador) {
      throw new ApiError("Este artigo está protegido: só administradores podem alterar a proteção dele.", 403);
    }
    await env.DB.prepare("UPDATE articles SET protection = ? WHERE id = ?")
      .bind(protection, article.id).run();
    return { ok: true };
  },

  async setArticleStatus(env, user, args) {
    requireRole(user, "administrador");
    const status = str(args.status, 20);
    if (!["published", "deleted"].includes(status)) throw new ApiError("Status inválido.");
    const article = await articleBySlug(env, str(args.slug, 120));
    if (!article) throw new ApiError("Artigo não encontrado.", 404);
    await env.DB.prepare("UPDATE articles SET status = ?, updated_at = ? WHERE id = ?")
      .bind(status, Date.now(), article.id).run();
    return { ok: true };
  },

  // ---- Códigos temporários de convite ----

  async createInviteCode(env, user, args) {
    const me = requireRole(user, "administrador");
    const role = str(args.role, 20) as Role;
    if (!(role in ROLE_RANK)) throw new ApiError("Cargo inválido.");
    if (ROLE_RANK[role] >= ROLE_RANK.administrador && me.role !== "burocrata") {
      throw new ApiError("Só um burocrata pode gerar códigos que concedem administrador ou burocrata.", 403);
    }
    const expiresInHours = Number(args.expiresInHours);
    if (!Number.isInteger(expiresInHours) || expiresInHours < 1 || expiresInHours > 720) {
      throw new ApiError("A validade precisa ser entre 1 hora e 30 dias.");
    }
    const maxUses = Number(args.maxUses);
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
      throw new ApiError("O limite de usos precisa ser um número entre 1 e 100.");
    }
    const code = newInviteCode();
    const prefix = code.slice(0, 14);
    const now = Date.now();
    const expiresAt = now + expiresInHours * 3600 * 1000;
    await env.DB.prepare(
      `INSERT INTO invite_codes (code_hash, prefix, role, note, max_uses, uses_count,
         created_by, created_by_name, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).bind(await sha256Hex(code), prefix, role, str(args.note, 120), maxUses,
      me.id, me.display_name, now, expiresAt).run();
    return { code, prefix, role, maxUses, expiresAt: new Date(expiresAt).toISOString() };
  },

  async listInviteCodes(env, user) {
    const me = requireRole(user, "administrador");
    const { results: codes } = await env.DB.prepare(
      "SELECT * FROM invite_codes ORDER BY id DESC LIMIT 200",
    ).all<InviteCodeRow>();
    const { results: uses } = await env.DB.prepare(
      "SELECT code_id, user_name, used_at FROM invite_code_uses ORDER BY id ASC",
    ).all<{ code_id: number; user_name: string; used_at: number }>();
    const usesByCode = new Map<number, { userName: string; usedAt: string }[]>();
    for (const u of uses) {
      const list = usesByCode.get(u.code_id) ?? [];
      list.push({ userName: u.user_name, usedAt: new Date(u.used_at).toISOString() });
      usesByCode.set(u.code_id, list);
    }
    return {
      myRole: me.role,
      codes: codes.map((c) => ({
        id: c.id, prefix: c.prefix, role: c.role, note: c.note,
        maxUses: c.max_uses, usesCount: c.uses_count, status: inviteStatus(c),
        createdByName: c.created_by_name,
        createdAt: new Date(c.created_at).toISOString(),
        expiresAt: new Date(c.expires_at).toISOString(),
        revokedByName: c.revoked_by_name,
        revokedAt: c.revoked_at ? new Date(c.revoked_at).toISOString() : null,
        uses: usesByCode.get(c.id) ?? [],
      })),
    };
  },

  async revokeInviteCode(env, user, args) {
    const me = requireRole(user, "administrador");
    const code = await env.DB.prepare("SELECT * FROM invite_codes WHERE id = ?")
      .bind(Number(args.id)).first<InviteCodeRow>();
    if (!code) throw new ApiError("Código não encontrado.", 404);
    if (code.revoked_at) throw new ApiError("Este código já foi revogado.");
    if (ROLE_RANK[code.role] >= ROLE_RANK.administrador && me.role !== "burocrata") {
      throw new ApiError("Só um burocrata pode revogar códigos que concedem administrador ou burocrata.", 403);
    }
    await env.DB.prepare(
      "UPDATE invite_codes SET revoked_at = ?, revoked_by_name = ? WHERE id = ? AND revoked_at IS NULL",
    ).bind(Date.now(), me.display_name, code.id).run();
    return { ok: true };
  },

  async redeemInviteCode(env, user, args) {
    const me = requireUser(user);
    const clean = (typeof args.code === "string" ? args.code : "").replace(/\s+/g, "");
    if (!clean) throw new ApiError("Cole o código de convite que você recebeu.");
    const invite = await inviteByCode(env, clean);
    if (!invite || inviteStatus(invite) !== "ativo") {
      throw new ApiError("Código de convite inválido, expirado, revogado ou já esgotado.");
    }
    if (ROLE_RANK[invite.role] <= ROLE_RANK[me.role]) {
      throw new ApiError("Seu cargo atual já é igual ou superior ao que este código concede — ele não foi consumido.");
    }
    const prior = await env.DB.prepare(
      "SELECT id FROM invite_code_uses WHERE code_id = ? AND user_id = ?",
    ).bind(invite.id, me.id).first();
    if (prior) throw new ApiError("Você já usou este código.");
    if (!(await claimInviteUse(env, invite.id, me.id, me.display_name))) {
      throw new ApiError("Código de convite inválido, expirado, revogado ou já esgotado.");
    }
    await env.DB.prepare("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
      .bind(invite.role, Date.now(), me.id).run();
    return { role: invite.role };
  },
};

// ---------- mídia (R2) ----------

async function handleMediaUpload(env: Env, req: Request): Promise<Response> {
  checkOrigin(req);
  const user = requireUser(await currentUser(env, req));
  const form = await req.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw new ApiError("Envie um arquivo de imagem.");
  const ext = IMAGE_TYPES[file.type];
  if (!ext) throw new ApiError("Formato não aceito. Envie PNG, JPEG, GIF ou WebP.");
  if (file.size === 0 || file.size > MAX_IMAGE_BYTES) {
    throw new ApiError("A imagem precisa ter até 5 MB.");
  }
  // Cotas para não sair do plano gratuito do R2 (10 GB/mês) sem perceber.
  const usage = await env.DB.prepare(
    `SELECT COALESCE(SUM(size), 0) AS total,
            COALESCE(SUM(CASE WHEN owner_id = ? THEN size ELSE 0 END), 0) AS mine
     FROM media`,
  ).bind(user.id).first<{ total: number; mine: number }>();
  if ((usage?.mine ?? 0) + file.size > USER_MEDIA_QUOTA) {
    throw new ApiError("Você atingiu seu limite de imagens (200 MB). Fale com a administração para ampliar.");
  }
  if ((usage?.total ?? 0) + file.size > TOTAL_MEDIA_QUOTA) {
    throw new ApiError("O armazenamento de imagens da wiki está cheio no momento.");
  }
  const key = `media/${new Date().getUTCFullYear()}/${randomToken(16)}.${ext}`;
  await env.MEDIA.put(key, file.stream(), {
    httpMetadata: { contentType: file.type, cacheControl: "public, max-age=31536000, immutable" },
    customMetadata: { owner: user.public_id ?? "" },
  });
  await env.DB.prepare(
    "INSERT INTO media (r2_key, owner_id, content_type, size, created_at) VALUES (?, ?, ?, ?, ?)",
  ).bind(key, user.id, file.type, file.size, Date.now()).run();
  return json({ url: `/${key}` });
}

async function handleMediaGet(env: Env, req: Request, path: string): Promise<Response> {
  let key: string;
  try {
    key = decodeURIComponent(path.slice(1));
  } catch {
    throw new ApiError("Imagem não encontrada.", 404);
  }
  if (!key.startsWith("media/") || key.includes("..")) throw new ApiError("Imagem não encontrada.", 404);
  const object = await env.MEDIA.get(key);
  if (!object) throw new ApiError("Imagem não encontrada.", 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("etag", object.httpEtag);
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "sandbox");
  headers.set("cache-control", "public, max-age=31536000, immutable");
  if (req.headers.get("if-none-match") === object.httpEtag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(object.body, { headers });
}

// ---------- SEO, RSS e API pública de leitura ----------

function xmlEsc(s: string): string {
  return s.replace(/[&<>"']/g, (ch) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch] ?? ch));
}

async function handleSitemap(env: Env, origin: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    "SELECT slug, updated_at FROM articles WHERE status = 'published' ORDER BY updated_at DESC LIMIT 5000",
  ).all<{ slug: string; updated_at: number }>();
  const staticPages = ["/", "/mudancas-recentes", "/ajuda/sobre", "/ajuda/regras", "/ajuda/privacidade", "/ajuda/licenca", "/ajuda/cargos"];
  const urls = [
    ...staticPages.map((p) => `  <url><loc>${xmlEsc(origin + p)}</loc></url>`),
    ...results.map((a) =>
      `  <url><loc>${xmlEsc(`${origin}/artigo/${encodeURIComponent(a.slug)}`)}</loc>` +
      `<lastmod>${new Date(a.updated_at).toISOString().slice(0, 10)}</lastmod></url>`),
  ];
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
  return new Response(xml, {
    headers: {
      "content-type": "application/xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
      "x-content-type-options": "nosniff",
    },
  });
}

async function handleRssFeed(env: Env, origin: string): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT r.id, r.title, r.editor_name, r.edit_summary, r.created_at, a.slug
     FROM revisions r JOIN articles a ON a.id = r.article_id
     WHERE a.status = 'published' ORDER BY r.id DESC LIMIT 30`,
  ).all<{ id: number; title: string; editor_name: string; edit_summary: string; created_at: number; slug: string }>();
  const items = results.map((r) => {
    const link = `${origin}/artigo/${encodeURIComponent(r.slug)}`;
    const revLink = `${origin}/revisao/${r.id}`;
    return [
      "    <item>",
      `      <title>${xmlEsc(r.title)}</title>`,
      `      <link>${xmlEsc(link)}</link>`,
      `      <guid isPermaLink="true">${xmlEsc(revLink)}</guid>`,
      `      <pubDate>${new Date(r.created_at).toUTCString()}</pubDate>`,
      `      <description>${xmlEsc(`${r.edit_summary || "Edição"} — por ${r.editor_name}`)}</description>`,
      "    </item>",
    ].join("\n");
  });
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">',
    "  <channel>",
    "    <title>Brasilpédia — Mudanças recentes</title>",
    `    <link>${xmlEsc(origin)}</link>`,
    "    <description>Últimas edições da Brasilpédia, a enciclopédia livre do Brasil (CC BY-SA 4.0).</description>",
    "    <language>pt-br</language>",
    `    <atom:link href="${xmlEsc(origin + "/feed.xml")}" rel="self" type="application/rss+xml" />`,
    ...items,
    "  </channel>",
    "</rss>",
  ].join("\n");
  return new Response(xml, {
    headers: {
      "content-type": "application/rss+xml; charset=utf-8",
      "cache-control": "public, max-age=600",
      "x-content-type-options": "nosniff",
    },
  });
}

async function handlePublicApi(env: Env, path: string, url: URL): Promise<Response> {
  const cors = {
    "access-control-allow-origin": "*",
    "cache-control": "public, max-age=300",
  };
  if (path === "/api/v1/articles") {
    const q = normalize(str(url.searchParams.get("q") ?? "", 200));
    const category = str(url.searchParams.get("category") ?? "", 60);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 25));
    const articles = await publishedArticles(env);
    const filtered = articles
      .filter((a) => !category || a.category === category)
      .filter((a) => !q || normalize(a.title).includes(q) || normalize(a.summary).includes(q) || normalize(a.tags).includes(q))
      .slice(0, limit)
      .map(articleCard);
    return json({ license: "CC BY-SA 4.0", count: filtered.length, articles: filtered }, 200, cors);
  }
  const match = /^\/api\/v1\/articles\/([^/]+)$/.exec(path);
  if (match?.[1]) {
    let slug: string;
    try { slug = decodeURIComponent(match[1]); } catch { throw new ApiError("Artigo não encontrado.", 404); }
    const article = await articleBySlug(env, slug);
    if (!article || article.status !== "published") throw new ApiError("Artigo não encontrado.", 404);
    const { results: revs } = await env.DB.prepare(
      "SELECT editor_name FROM revisions WHERE article_id = ? ORDER BY id ASC",
    ).bind(article.id).all<{ editor_name: string }>();
    return json({
      license: "CC BY-SA 4.0",
      article: { ...articleCard(article), content: article.content },
      contributors: [...new Set(revs.map((r) => r.editor_name))],
    }, 200, cors);
  }
  throw new ApiError("Rota não encontrada.", 404);
}

// ---------- entrada ----------

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/sitemap.xml") {
        if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError("Método não permitido.", 405);
        return await handleSitemap(env, url.origin);
      }
      if (path === "/robots.txt") {
        if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError("Método não permitido.", 405);
        return new Response(`User-agent: *\nAllow: /\nSitemap: ${url.origin}/sitemap.xml\n`, {
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "public, max-age=86400",
          },
        });
      }
      if (path === "/feed.xml") {
        if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError("Método não permitido.", 405);
        return await handleRssFeed(env, url.origin);
      }
      if (path.startsWith("/api/v1/")) {
        if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError("Método não permitido.", 405);
        return await handlePublicApi(env, path, url);
      }
      if (path === "/actions") {
        if (req.method !== "POST") throw new ApiError("Método não permitido.", 405);
        checkOrigin(req);
        const body = await req.json<{ action?: string; args?: Args }>().catch(() => ({} as { action?: string; args?: Args }));
        const handler = body.action ? actions[body.action] : undefined;
        if (!handler) throw new ApiError("Ação desconhecida.", 404);
        const user = await currentUser(env, req);
        const data = await handler(env, user, body.args ?? {});
        return json({ data });
      }
      if (path.startsWith("/api/auth/")) {
        if (req.method !== "POST") throw new ApiError("Método não permitido.", 405);
        return await handleAuth(env, req, path);
      }
      if (path === "/api/media") {
        if (req.method !== "POST") throw new ApiError("Método não permitido.", 405);
        return await handleMediaUpload(env, req);
      }
      if (path.startsWith("/media/")) {
        if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError("Método não permitido.", 405);
        return await handleMediaGet(env, req, path);
      }
      // Bundle JS dividido em pedaços no build (cloudflare/build.mjs):
      // /assets/app-<hash>.js remonta assets/piece-<hash>-NN.js em ordem.
      const appBundle = /^\/assets\/app-([A-Za-z0-9_-]+)\.js$/.exec(path);
      if (appBundle) {
        if (req.method !== "GET" && req.method !== "HEAD") throw new ApiError("Método não permitido.", 405);
        const parts: ArrayBuffer[] = [];
        for (let i = 0; i < 64; i++) {
          const piecePath = `/assets/piece-${appBundle[1]}-${String(i).padStart(2, "0")}.js`;
          const piece = await env.ASSETS.fetch(new Request(new URL(piecePath, url.origin)));
          const type = piece.headers.get("content-type") ?? "";
          // Sem o pedaço, o fallback SPA devolve o index.html: é o fim.
          if (!piece.ok || type.includes("text/html")) break;
          parts.push(await piece.arrayBuffer());
        }
        if (!parts.length) throw new ApiError("Arquivo não encontrado.", 404);
        const total = parts.reduce((n, p) => n + p.byteLength, 0);
        const body = new Uint8Array(total);
        let off = 0;
        for (const p of parts) { body.set(new Uint8Array(p), off); off += p.byteLength; }
        return new Response(req.method === "HEAD" ? null : body, {
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "cache-control": "public, max-age=31536000, immutable",
            "x-content-type-options": "nosniff",
          },
        });
      }
      // Interface (Static Assets). SPA: rotas desconhecidas caem no index.html
      // pela configuração not_found_handling do wrangler.jsonc.
      // A página inicial passa pelo Worker (run_worker_first) para receber
      // os cabeçalhos de segurança abaixo.
      const assetRes = await env.ASSETS.fetch(req);
      const headers = new Headers(assetRes.headers);
      headers.set("x-content-type-options", "nosniff");
      headers.set("referrer-policy", "strict-origin-when-cross-origin");
      headers.set("x-frame-options", "DENY");
      headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
      headers.set("content-security-policy",
        "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; " +
        "style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; " +
        "connect-src 'self' https://challenges.cloudflare.com; " +
        "frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; " +
        "base-uri 'self'; form-action 'self'");
      return new Response(assetRes.body, { status: assetRes.status, headers });
    } catch (e) {
      if (e instanceof ApiError) return json({ error: e.message }, e.status);
      console.error("Erro inesperado:", e instanceof Error ? `${e.name}: ${e.message}` : String(e));
      return json({ error: "Algo deu errado no servidor. Tente de novo em instantes." }, 500);
    }
  },
};
