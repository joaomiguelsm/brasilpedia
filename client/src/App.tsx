// Brasilpédia — enciclopédia colaborativa estilo Wikipédia, em português.
// Liberdade criativa, pseudônimos (privacidade), cargos de administração e
// todo o conteúdo sob CC BY-SA 4.0.
import { createContext, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { SafeAreaTopScrim, useSpaceViewer } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api, authApi, uploadMedia, type ApiResponse } from "./api";

const FIELDS = actionFields<typeof Actions>();
const LICENSE_URL = "https://creativecommons.org/licenses/by-sa/4.0/deed.pt";

type Home = ApiResponse<typeof api, "getHome">;
type Card = Home["recent"][number];
type Me = Home["me"];
type Role = "editor" | "revisor" | "administrador" | "burocrata";
const ROLE_LABEL: Record<Role, string> = {
  editor: "Editor", revisor: "Revisor", administrador: "Administrador", burocrata: "Burocrata",
};
const ROLE_RANK: Record<Role, number> = { editor: 1, revisor: 2, administrador: 3, burocrata: 4 };
const CATEGORY_SUGGESTIONS = [
  "Geral", "História", "Geografia", "Ciência", "Natureza", "Arte", "Cultura",
  "Esporte", "Tecnologia", "Biografia", "Sociedade", "Música", "Cinema", "Literatura",
];

type View =
  | { kind: "home" }
  | { kind: "article"; slug: string; tab: "artigo" | "discussao" | "historico" }
  | { kind: "edit"; slug: string | null; prefillTitle?: string }
  | { kind: "search"; query: string; category: string }
  | { kind: "recent" }
  | { kind: "watchlist" }
  | { kind: "profile" }
  | { kind: "user"; userId: string }
  | { kind: "admin" }
  | { kind: "help"; page: HelpPage }
  | { kind: "auth"; mode: "login" | "register" | "forgot" | "reset"; resetToken?: string }
  | { kind: "revision"; revisionId: number };

type HelpPage = "sobre" | "regras" | "privacidade" | "licenca" | "cargos";

// "cloudflare": site público com login próprio e upload de imagens (R2).
// "muse": identidade vem da plataforma; sem telas de login.
const AuthModeContext = createContext<{ authMode: "muse" | "cloudflare"; turnstileSiteKey: string }>(
  { authMode: "muse", turnstileSiteKey: "" },
);
type Navigate = (v: View) => void;

function slugify(title: string): string {
  return title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "artigo";
}

// ---------- Roteamento por URL (History API) ----------

function viewToUrl(v: View): string {
  switch (v.kind) {
    case "home": return "/";
    case "article": {
      const qs = v.tab === "artigo" ? "" : `?aba=${v.tab}`;
      return `/artigo/${encodeURIComponent(v.slug)}${qs}`;
    }
    case "edit": {
      if (v.slug) return `/editar/${encodeURIComponent(v.slug)}`;
      const qs = v.prefillTitle ? `?titulo=${encodeURIComponent(v.prefillTitle)}` : "";
      return `/editar${qs}`;
    }
    case "search": {
      const params = new URLSearchParams();
      if (v.query) params.set("q", v.query);
      if (v.category) params.set("categoria", v.category);
      const qs = params.toString();
      return qs ? `/busca?${qs}` : "/busca";
    }
    case "recent": return "/mudancas-recentes";
    case "watchlist": return "/vigiados";
    case "profile": return "/perfil";
    case "user": return `/usuario/${encodeURIComponent(v.userId)}`;
    case "admin": return "/admin";
    case "help": return `/ajuda/${v.page}`;
    case "revision": return `/revisao/${v.revisionId}`;
    case "auth":
      if (v.mode === "register") return "/criar-conta";
      if (v.mode === "forgot") return "/recuperar-senha";
      if (v.mode === "reset") return "/redefinir-senha";
      return "/entrar";
  }
}

const HELP_PAGES: HelpPage[] = ["sobre", "regras", "privacidade", "licenca", "cargos"];

function urlToView(pathname: string, search: string): View {
  const params = new URLSearchParams(search);
  const resetToken = params.get("reset")?.trim();
  if (resetToken) return { kind: "auth", mode: "reset", resetToken };
  const p = pathname.replace(/\/+$/, "") || "/";
  if (p === "/") return { kind: "home" };
  if (p === "/mudancas-recentes") return { kind: "recent" };
  if (p === "/vigiados") return { kind: "watchlist" };
  if (p === "/perfil") return { kind: "profile" };
  if (p === "/admin") return { kind: "admin" };
  if (p === "/entrar") return { kind: "auth", mode: "login" };
  if (p === "/criar-conta") return { kind: "auth", mode: "register" };
  if (p === "/recuperar-senha") return { kind: "auth", mode: "forgot" };
  if (p === "/redefinir-senha") return { kind: "auth", mode: "reset" };
  if (p === "/busca") {
    return { kind: "search", query: params.get("q") ?? "", category: params.get("categoria") ?? "" };
  }
  if (p === "/editar") {
    const title = params.get("titulo") ?? undefined;
    return { kind: "edit", slug: null, prefillTitle: title };
  }
  let m: RegExpExecArray | null;
  if ((m = /^\/artigo\/([^/]+)$/.exec(p)) && m[1]) {
    const aba = params.get("aba");
    const tab = aba === "discussao" || aba === "historico" ? aba : "artigo";
    try { return { kind: "article", slug: decodeURIComponent(m[1]), tab }; } catch { return { kind: "home" }; }
  }
  if ((m = /^\/editar\/([^/]+)$/.exec(p)) && m[1]) {
    try { return { kind: "edit", slug: decodeURIComponent(m[1]) }; } catch { return { kind: "home" }; }
  }
  if ((m = /^\/usuario\/([^/]+)$/.exec(p)) && m[1]) {
    try { return { kind: "user", userId: decodeURIComponent(m[1]) }; } catch { return { kind: "home" }; }
  }
  if ((m = /^\/ajuda\/([^/]+)$/.exec(p)) && m[1]) {
    const page = m[1] as HelpPage;
    if (HELP_PAGES.includes(page)) return { kind: "help", page };
  }
  if ((m = /^\/revisao\/(\d+)$/.exec(p)) && m[1]) {
    return { kind: "revision", revisionId: Number(m[1]) };
  }
  return { kind: "home" };
}

// ---------- Sumário automático (ToC) ----------

interface TocItem { id: string; level: number; text: string }

function extractToc(content: string): TocItem[] {
  const items: TocItem[] = [];
  const used = new Map<string, number>();
  for (const raw of content.split("\n")) {
    const m = /^(#{2,3})\s+(.*)$/.exec(raw.trimEnd());
    if (!m) continue;
    const level = (m[1] ?? "##").length;
    const text = (m[2] ?? "").replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_s, t, l) => (l || t).trim()).trim();
    if (!text) continue;
    const base = slugify(text);
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    items.push({ id: n === 0 ? `sec-${base}` : `sec-${base}-${n}`, level, text });
  }
  return items;
}

// ---------- Diff simples linha a linha (LCS) ----------

type DiffLine = { kind: "same" | "add" | "del"; text: string };

function computeLineDiff(beforeText: string, afterText: string): DiffLine[] {
  const a = beforeText.split("\n");
  const b = afterText.split("\n");
  if (a.length * b.length > 250_000) {
    // Fallback rápido para textos muito grandes
    const out: DiffLine[] = [];
    const max = Math.max(a.length, b.length);
    for (let i = 0; i < max; i++) {
      if (a[i] === b[i]) out.push({ kind: "same", text: a[i] ?? "" });
      else {
        if (i < a.length) out.push({ kind: "del", text: a[i] ?? "" });
        if (i < b.length) out.push({ kind: "add", text: b[i] ?? "" });
      }
    }
    return out;
  }
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      if (a[i] === b[j]) dp[i]![j] = 1 + (dp[i + 1]?.[j + 1] ?? 0);
      else dp[i]![j] = Math.max(dp[i + 1]?.[j] ?? 0, dp[i]?.[j + 1] ?? 0);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { out.push({ kind: "same", text: a[i] ?? "" }); i++; j++; }
    else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) { out.push({ kind: "del", text: a[i] ?? "" }); i++; }
    else { out.push({ kind: "add", text: b[j] ?? "" }); j++; }
  }
  while (i < a.length) { out.push({ kind: "del", text: a[i++] ?? "" }); }
  while (j < b.length) { out.push({ kind: "add", text: b[j++] ?? "" }); }
  return out;
}

function fmtDate(iso: string): string {
  const d = new Date(iso);
  return d.toLocaleDateString("pt-BR", { day: "numeric", month: "long", year: "numeric" });
}
function fmtDateTime(iso: string): string {
  const d = new Date(iso);
  return `${d.toLocaleDateString("pt-BR")} às ${d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}`;
}

// ---------- Renderização segura do texto dos artigos ----------
// Suporta: ## títulos, **negrito**, *itálico*, `código`, listas, citações,
// [[Artigo]] / [[Artigo|texto]] (link interno) e [texto](https://…) externo.

function renderInline(text: string, nav: Navigate, existing: Set<string>, depth = 0): ReactNode[] {
  if (depth > 3) return [text];
  const pattern = /(!\[([^\]]*)\]\((\/media\/[^\s)]+)\))|(\[\[([^\]|]+)(?:\|([^\]]*))?\]\])|(\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))|(\*\*([^*]+)\*\*)|(\*([^*]+)\*)|(`([^`]+)`)/g;
  const out: ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let key = 0;
  while ((m = pattern.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) {
      out.push(
        <img key={key++} src={m[3]} alt={m[2] ?? ""} loading="lazy"
          className="my-2 block max-h-[32rem] w-auto max-w-full border border-[var(--border-soft)]" />,
      );
    } else if (m[4]) {
      const title = (m[5] ?? "").trim();
      const label = (m[6] ?? title).trim();
      const slug = slugify(title);
      const exists = existing.has(slug);
      out.push(
        <a key={key++} href={exists ? `/artigo/${encodeURIComponent(slug)}` : `/editar?titulo=${encodeURIComponent(title)}`}
          className={exists ? "wiki-link" : "wiki-redlink"}
          title={exists ? title : `${title} (artigo ainda não existe)`}
          onClick={(e) => { e.preventDefault(); nav(exists
            ? { kind: "article", slug, tab: "artigo" }
            : { kind: "edit", slug: null, prefillTitle: title }); }}>
          {label}
        </a>,
      );
    } else if (m[7]) {
      out.push(
        <a key={key++} href={m[9]} target="_blank" rel="noreferrer" className="wiki-link">
          {m[8]} ↗
        </a>,
      );
    } else if (m[10]) {
      out.push(<strong key={key++}>{renderInline(m[11] ?? "", nav, existing, depth + 1)}</strong>);
    } else if (m[12]) {
      out.push(<em key={key++}>{renderInline(m[13] ?? "", nav, existing, depth + 1)}</em>);
    } else if (m[14]) {
      out.push(<code key={key++}>{m[15]}</code>);
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function ArticleBody({ content, nav, existingSlugs }: { content: string; nav: Navigate; existingSlugs: string[] }) {
  const existing = new Set(existingSlugs);
  const lines = content.split("\n");
  const blocks: ReactNode[] = [];
  const usedIds = new Map<string, number>();
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  let quote: string[] = [];
  let key = 0;

  const headingId = (rawText: string) => {
    const clean = rawText.replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_s, t, l) => (l || t).trim()).trim();
    const base = slugify(clean);
    const n = usedIds.get(base) ?? 0;
    usedIds.set(base, n + 1);
    return n === 0 ? `sec-${base}` : `sec-${base}-${n}`;
  };

  const flushPara = () => {
    if (para.length) {
      blocks.push(<p key={key++}>{renderInline(para.join(" "), nav, existing)}</p>);
      para = [];
    }
  };
  const flushList = () => {
    if (list) {
      const items = list.items.map((it, i) => <li key={i}>{renderInline(it, nav, existing)}</li>);
      blocks.push(list.ordered ? <ol key={key++}>{items}</ol> : <ul key={key++}>{items}</ul>);
      list = null;
    }
  };
  const flushQuote = () => {
    if (quote.length) {
      blocks.push(<blockquote key={key++}>{renderInline(quote.join(" "), nav, existing)}</blockquote>);
      quote = [];
    }
  };
  const flushAll = () => { flushPara(); flushList(); flushQuote(); };

  for (const raw of lines) {
    const line = raw.trimEnd();
    const heading = /^(#{2,4})\s+(.*)$/.exec(line);
    const ul = /^[-*]\s+(.*)$/.exec(line);
    const ol = /^\d+[.)]\s+(.*)$/.exec(line);
    if (!line.trim()) { flushAll(); continue; }
    if (/^---+$/.test(line.trim())) { flushAll(); blocks.push(<hr key={key++} className="my-4 border-[var(--border-soft)]" />); continue; }
    if (heading) {
      flushAll();
      const level = (heading[1] ?? "##").length;
      const text = heading[2] ?? "";
      const id = level <= 3 ? headingId(text) : undefined;
      if (level === 2) blocks.push(<h2 key={key++} id={id}>{renderInline(text, nav, existing)}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++} id={id}>{renderInline(text, nav, existing)}</h3>);
      else blocks.push(<h4 key={key++}>{renderInline(text, nav, existing)}</h4>);
      continue;
    }
    if (line.startsWith(">")) { flushPara(); flushList(); quote.push(line.replace(/^>\s?/, "")); continue; }
    if (ul || ol) {
      flushPara(); flushQuote();
      const ordered = !!ol;
      if (!list || list.ordered !== ordered) { flushList(); list = { ordered, items: [] }; }
      list.items.push((ul?.[1] ?? ol?.[1] ?? ""));
      continue;
    }
    flushList(); flushQuote();
    para.push(line.trim());
  }
  flushAll();
  return <div className="article-body">{blocks}</div>;
}

// ---------- Peças de interface ----------

function RoleBadge({ role }: { role: Role }) {
  const styles: Record<Role, string> = {
    editor: "bg-[var(--box)] text-[var(--dim)] border-[var(--border-soft)]",
    revisor: "bg-emerald-50 text-emerald-800 border-emerald-300 dark:bg-emerald-950/60 dark:text-emerald-200 dark:border-emerald-700",
    administrador: "bg-amber-50 text-amber-900 border-amber-300 dark:bg-amber-950/60 dark:text-amber-200 dark:border-amber-700",
    burocrata: "bg-violet-50 text-violet-900 border-violet-300 dark:bg-violet-950/60 dark:text-violet-200 dark:border-violet-700",
  };
  return (
    <span className={`inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${styles[role]}`}>
      {ROLE_LABEL[role]}
    </span>
  );
}

function ProtectionBadge({ protection }: { protection: Card["protection"] }) {
  if (protection === "open") return null;
  return (
    <span className="inline-block rounded-full border border-[var(--warn-border)] bg-[var(--warn-bg)] px-2 py-0.5 text-xs">
      {protection === "semi" ? "🔒 Semiprotegido" : "🔒 Protegido"}
    </span>
  );
}

function ArticleListItem({ card, nav }: { card: Card; nav: Navigate }) {
  return (
    <li className="border-b border-[var(--border-soft)] py-3 last:border-b-0">
      <a href="#" className="wiki-link font-serif text-lg"
        onClick={(e) => { e.preventDefault(); nav({ kind: "article", slug: card.slug, tab: "artigo" }); }}>
        {card.title}
      </a>{" "}
      <ProtectionBadge protection={card.protection} />
      {card.summary && <p className="mt-0.5 text-sm text-[var(--dim)]">{card.summary}</p>}
      <p className="mt-1 text-xs text-[var(--dim)]">
        {card.category} · editado em {fmtDate(card.updatedAt)}
        {card.tags && <> · {card.tags}</>}
      </p>
    </li>
  );
}

function ErrorNote({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="my-3 border border-[var(--danger)] bg-[var(--warn-bg)] px-3 py-2 text-sm text-[var(--danger)]">
      {message}
    </p>
  );
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : "Algo deu errado. Tente de novo.";
}

const btnPrimary = "rounded-sm bg-[var(--accent)] px-4 py-2 text-sm font-medium text-[var(--on-accent)] disabled:opacity-50";
const btnGhost = "rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 text-sm text-[var(--text)] disabled:opacity-50";
const inputCls = "w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base text-[var(--text)]";

// ---------- Gerador de pseudônimos (estilo Reddit, autores brasileiros) ----------
// Combinação aleatória: sobrenome/nome de autor(a) brasileiro(a) + palavra
// temática da obra ou palavra engraçada + número opcional, sem espaços:
// AssisCurioso_4821, LispectorSonhadora, RosaDoSertao_77…
// É homenagem declarada, não imitação: a tela deixa claro que é pseudônimo
// gerado e a pessoa pode editar livremente.

interface AuthorTheme { token: string; hint: string }
interface AuthorSeed { token: string; full: string; themes: AuthorTheme[] }

const AUTHOR_SEEDS: AuthorSeed[] = [
  { token: "Assis", full: "Machado de Assis", themes: [
    { token: "Curioso", hint: "o olhar curioso de Machado de Assis" },
    { token: "DomCasmurro", hint: "Dom Casmurro, de Machado de Assis" },
    { token: "OlhosDeRessaca", hint: "os “olhos de ressaca” da Capitu, de Machado de Assis" },
    { token: "BrasCubas", hint: "Brás Cubas, de Machado de Assis" },
    { token: "IroniaFina", hint: "a ironia fina de Machado de Assis" },
  ] },
  { token: "Lispector", full: "Clarice Lispector", themes: [
    { token: "Sonhadora", hint: "o clima de sonho de Clarice Lispector" },
    { token: "HoraDaEstrela", hint: "A Hora da Estrela, de Clarice Lispector" },
    { token: "Macabea", hint: "Macabéa, de Clarice Lispector" },
    { token: "AguaViva", hint: "Água Viva, de Clarice Lispector" },
    { token: "Introspectiva", hint: "a introspecção de Clarice Lispector" },
  ] },
  { token: "Rosa", full: "Guimarães Rosa", themes: [
    { token: "DoSertao", hint: "o sertão de Guimarães Rosa" },
    { token: "GrandeSertao", hint: "Grande Sertão: Veredas, de Guimarães Rosa" },
    { token: "Veredas", hint: "as veredas de Guimarães Rosa" },
    { token: "Riobaldo", hint: "Riobaldo, de Guimarães Rosa" },
    { token: "Travessia", hint: "“o que existe é travessia”, de Guimarães Rosa" },
  ] },
  { token: "Drummond", full: "Carlos Drummond de Andrade", themes: [
    { token: "PedraNoCaminho", hint: "“no meio do caminho tinha uma pedra”, de Drummond" },
    { token: "RosaDoPovo", hint: "A Rosa do Povo, de Drummond" },
    { token: "PoetaDeItabira", hint: "Drummond, o poeta de Itabira" },
    { token: "ClaroEnigma", hint: "Claro Enigma, de Drummond" },
    { token: "Quadrilha", hint: "Quadrilha, poema de Drummond" },
  ] },
  { token: "Meireles", full: "Cecília Meireles", themes: [
    { token: "OuIstoOuAquilo", hint: "Ou Isto ou Aquilo, de Cecília Meireles" },
    { token: "MarAbsoluto", hint: "Mar Absoluto, de Cecília Meireles" },
    { token: "Romanceiro", hint: "o Romanceiro da Inconfidência, de Cecília Meireles" },
    { token: "PoetaDoMar", hint: "Cecília Meireles e o mar" },
  ] },
  { token: "Amado", full: "Jorge Amado", themes: [
    { token: "CapitaoDeAreia", hint: "Capitães da Areia, de Jorge Amado" },
    { token: "CravoECanela", hint: "Gabriela, Cravo e Canela, de Jorge Amado" },
    { token: "DonaFlor", hint: "Dona Flor e Seus Dois Maridos, de Jorge Amado" },
    { token: "Tieta", hint: "Tieta do Agreste, de Jorge Amado" },
  ] },
  { token: "Lobato", full: "Monteiro Lobato", themes: [
    { token: "SitioAmarelo", hint: "o Sítio do Picapau Amarelo, de Monteiro Lobato" },
    { token: "PicapauAmarelo", hint: "o Sítio do Picapau Amarelo, de Monteiro Lobato" },
    { token: "Emilia", hint: "a Emília, de Monteiro Lobato" },
    { token: "JecaTatu", hint: "o Jeca Tatu, de Monteiro Lobato" },
  ] },
  { token: "Ramos", full: "Graciliano Ramos", themes: [
    { token: "VidasSecas", hint: "Vidas Secas, de Graciliano Ramos" },
    { token: "Baleia", hint: "Baleia, a cachorra de Vidas Secas" },
    { token: "SaoBernardo", hint: "São Bernardo, de Graciliano Ramos" },
    { token: "SertaoSeco", hint: "o sertão seco de Graciliano Ramos" },
  ] },
  { token: "Barreto", full: "Lima Barreto", themes: [
    { token: "TristeFim", hint: "Triste Fim de Policarpo Quaresma, de Lima Barreto" },
    { token: "PolicarpoQuaresma", hint: "Policarpo Quaresma, de Lima Barreto" },
    { token: "CronistaDoRio", hint: "Lima Barreto, cronista do Rio" },
    { token: "Bruzundangas", hint: "Os Bruzundangas, de Lima Barreto" },
  ] },
  { token: "Carolina", full: "Carolina Maria de Jesus", themes: [
    { token: "QuartoDeDespejo", hint: "Quarto de Despejo, de Carolina Maria de Jesus" },
    { token: "DiarioDeBitita", hint: "Diário de Bitita, de Carolina Maria de Jesus" },
    { token: "EscritoraDoDiario", hint: "o diário de Carolina Maria de Jesus" },
  ] },
  { token: "Evaristo", full: "Conceição Evaristo", themes: [
    { token: "Escrevivencia", hint: "a escrevivência de Conceição Evaristo" },
    { token: "OlhosDagua", hint: "Olhos d'Água, de Conceição Evaristo" },
    { token: "BecosDaMemoria", hint: "Becos da Memória, de Conceição Evaristo" },
    { token: "PonciaVicencio", hint: "Ponciá Vicêncio, de Conceição Evaristo" },
  ] },
  { token: "Suassuna", full: "Ariano Suassuna", themes: [
    { token: "AutoDaCompadecida", hint: "O Auto da Compadecida, de Ariano Suassuna" },
    { token: "JoaoGrilo", hint: "João Grilo, de Ariano Suassuna" },
    { token: "PedraDoReino", hint: "A Pedra do Reino, de Ariano Suassuna" },
    { token: "Armorial", hint: "o Movimento Armorial, de Ariano Suassuna" },
  ] },
  { token: "Queiroz", full: "Rachel de Queiroz", themes: [
    { token: "Quinze", hint: "O Quinze, de Rachel de Queiroz" },
    { token: "MariaMoura", hint: "Memorial de Maria Moura, de Rachel de Queiroz" },
    { token: "CronistaCearense", hint: "Rachel de Queiroz, cronista cearense" },
  ] },
  { token: "Bandeira", full: "Manuel Bandeira", themes: [
    { token: "VouMeEmbora", hint: "“Vou-me embora pra Pasárgada”, de Manuel Bandeira" },
    { token: "Pasargada", hint: "Pasárgada, de Manuel Bandeira" },
    { token: "Libertinagem", hint: "Libertinagem, de Manuel Bandeira" },
    { token: "EstrelaDaManha", hint: "Estrela da Manhã, de Manuel Bandeira" },
  ] },
  { token: "Vinicius", full: "Vinicius de Moraes", themes: [
    { token: "Soneto", hint: "os sonetos de Vinicius de Moraes" },
    { token: "PoetaDoAmor", hint: "Vinicius de Moraes, poeta do amor" },
    { token: "Orfeu", hint: "Orfeu da Conceição, de Vinicius de Moraes" },
    { token: "SambaDaBencao", hint: "Samba da Bênção, de Vinicius de Moraes" },
  ] },
  { token: "Cabral", full: "João Cabral de Melo Neto", themes: [
    { token: "Severino", hint: "Morte e Vida Severina, de João Cabral de Melo Neto" },
    { token: "RioCapibaribe", hint: "o rio Capibaribe, de João Cabral de Melo Neto" },
    { token: "EngenheiroDeVersos", hint: "João Cabral, o engenheiro de versos" },
    { token: "PedraDoSono", hint: "Pedra do Sono, de João Cabral de Melo Neto" },
  ] },
  { token: "Telles", full: "Lygia Fagundes Telles", themes: [
    { token: "Ciranda", hint: "Ciranda de Pedra, de Lygia Fagundes Telles" },
    { token: "AntesDoBaileVerde", hint: "Antes do Baile Verde, de Lygia Fagundes Telles" },
    { token: "SeminarioDosRatos", hint: "Seminário dos Ratos, de Lygia Fagundes Telles" },
  ] },
  { token: "Braga", full: "Rubem Braga", themes: [
    { token: "Cronista", hint: "Rubem Braga, o cronista" },
    { token: "SabiaELaranjeira", hint: "“O sabiá e a laranjeira”, de Rubem Braga" },
    { token: "CronicaDoRio", hint: "as crônicas cariocas de Rubem Braga" },
  ] },
  { token: "Sabino", full: "Fernando Sabino", themes: [
    { token: "EncontroMarcado", hint: "O Encontro Marcado, de Fernando Sabino" },
    { token: "GrandeMentecapto", hint: "O Grande Mentecapto, de Fernando Sabino" },
    { token: "CronistaMineiro", hint: "Fernando Sabino, cronista mineiro" },
  ] },
  { token: "Millor", full: "Millôr Fernandes", themes: [
    { token: "Humor", hint: "o humor de Millôr Fernandes" },
    { token: "FraseAfiada", hint: "as frases afiadas de Millôr Fernandes" },
    { token: "Desenhista", hint: "Millôr Fernandes, desenhista e humorista" },
  ] },
  { token: "Prado", full: "Adélia Prado", themes: [
    { token: "Bagagem", hint: "Bagagem, de Adélia Prado" },
    { token: "PoesiaMineira", hint: "a poesia mineira de Adélia Prado" },
    { token: "SolteOsCachorros", hint: "Solte os Cachorros, de Adélia Prado" },
  ] },
  { token: "Hilst", full: "Hilda Hilst", themes: [
    { token: "Obscena", hint: "A Obscena Senhora D, de Hilda Hilst" },
    { token: "CasaDoSol", hint: "a Casa do Sol, de Hilda Hilst" },
    { token: "PoetaIntensa", hint: "a intensidade de Hilda Hilst" },
  ] },
  { token: "Nassar", full: "Raduan Nassar", themes: [
    { token: "LavouraArcaica", hint: "Lavoura Arcaica, de Raduan Nassar" },
    { token: "CopoDeColera", hint: "Um Copo de Cólera, de Raduan Nassar" },
  ] },
  { token: "Hatoum", full: "Milton Hatoum", themes: [
    { token: "DoisIrmaos", hint: "Dois Irmãos, de Milton Hatoum" },
    { token: "OrfaosDoEldorado", hint: "Órfãos do Eldorado, de Milton Hatoum" },
    { token: "CinzasDoNorte", hint: "Cinzas do Norte, de Milton Hatoum" },
  ] },
  { token: "AnaMachado", full: "Ana Maria Machado", themes: [
    { token: "BisaBia", hint: "Bisa Bia, Bisa Bel, de Ana Maria Machado" },
    { token: "HistoriaAoContrario", hint: "História Meio ao Contrário, de Ana Maria Machado" },
  ] },
  { token: "Rocha", full: "Ruth Rocha", themes: [
    { token: "MarceloMarmelo", hint: "Marcelo, Marmelo, Martelo, de Ruth Rocha" },
    { token: "PalavraDeCrianca", hint: "Ruth Rocha e a palavra das crianças" },
  ] },
  { token: "Ziraldo", full: "Ziraldo", themes: [
    { token: "MeninoMaluquinho", hint: "O Menino Maluquinho, de Ziraldo" },
    { token: "PanelaNaCabeca", hint: "a panela na cabeça do Menino Maluquinho, de Ziraldo" },
    { token: "TurmaDoPerere", hint: "a Turma do Pererê, de Ziraldo" },
  ] },
  { token: "Macunaima", full: "Mário de Andrade", themes: [
    { token: "HeroiSemCarater", hint: "Macunaíma, o herói sem nenhum caráter, de Mário de Andrade" },
    { token: "PauliceiaDesvairada", hint: "Pauliceia Desvairada, de Mário de Andrade" },
  ] },
];

// Palavras engraçadas para misturar com o sobrenome do autor, bem no
// espírito “Quiet_Giraffe”: bichos, comidas e jeitos brasileiros.
const FUNNY_WORDS: string[] = [
  "Capivara", "Tatu", "Arara", "Sabia", "Jacare", "Onca", "Tamandua", "Boto",
  "Tucano", "Jabuticaba", "IpeAmarelo", "PaoDeQueijo", "Brigadeiro", "Feijoada",
  "CafePassado", "Curioso", "Sonhador", "Distraido", "Teimoso", "Preguicoso",
  "Apressado", "Calmo", "Barulhento", "Silencioso", "Inventivo", "Nostalgico",
  "Aventureiro", "Desastrado", "Serelepe", "Tagarela", "Madrugador", "Noturno",
  "Lunar", "Sertanejo", "Praieiro", "Leitor", "Rabiscador", "ContadorDeCausos",
];

function pick<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)] as T;
}

interface PseudonymSuggestion { name: string; hint: string }

function generatePseudonym(previous: string): PseudonymSuggestion {
  for (let attempt = 0; attempt < 30; attempt++) {
    const author = pick(AUTHOR_SEEDS);
    const roll = Math.random();
    let second: string;
    let hint: string;
    if (roll < 0.55) {
      const theme = pick(author.themes);
      second = theme.token;
      hint = `Inspirado em ${theme.hint}.`;
    } else if (roll < 0.85) {
      second = pick(FUNNY_WORDS);
      hint = `${author.full} + “${second}”, porque sim — combinação aleatória em homenagem.`;
    } else {
      // Mistura autores: sobrenome de um, tema da obra de outro.
      const other = pick(AUTHOR_SEEDS.filter((a) => a.token !== author.token));
      const theme = pick(other.themes);
      second = theme.token;
      hint = `Mistura de ${author.full} com ${theme.hint}.`;
    }
    const separator = Math.random() < 0.3 ? "_" : "";
    let name = `${author.token}${separator}${second}`;
    if (Math.random() < 0.45) {
      const digits = pick([2, 2, 3, 4]);
      const n = Math.floor(Math.random() * (10 ** digits - 10 ** (digits - 1))) + 10 ** (digits - 1);
      name = `${name}_${n}`;
    }
    if (name.length <= 40 && name !== previous) return { name, hint };
  }
  return { name: `AssisCurioso_${1000 + Math.floor(Math.random() * 9000)}`, hint: "Inspirado em Machado de Assis." };
}

type PseudonymStatus =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "available" }
  | { kind: "taken"; suggestion: string | null }
  | { kind: "unknown" };

function PseudonymField({ id, value, onChange, disabled, autoComplete }: {
  id: string; value: string; onChange: (v: string) => void;
  disabled?: boolean; autoComplete?: string;
}) {
  const [hint, setHint] = useState("");
  const [status, setStatus] = useState<PseudonymStatus>({ kind: "idle" });
  const checkSeq = useRef(0);

  useEffect(() => {
    const name = value.trim();
    if (name.length < 2) { setStatus({ kind: "idle" }); return; }
    setStatus({ kind: "checking" });
    const seq = ++checkSeq.current;
    const timer = setTimeout(() => {
      api.checkPseudonym({ displayName: name })
        .then((r) => {
          if (checkSeq.current !== seq) return;
          setStatus(r.available
            ? { kind: "available" }
            : { kind: "taken", suggestion: r.suggestion });
        })
        .catch(() => { if (checkSeq.current === seq) setStatus({ kind: "unknown" }); });
    }, 500);
    return () => clearTimeout(timer);
  }, [value]);

  const generate = () => {
    const suggestion = generatePseudonym(value.trim());
    setHint(suggestion.hint);
    onChange(suggestion.name);
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor={id} className="font-medium">Pseudônimo</label>
        <button type="button" className={`${btnGhost} px-2.5 py-1 text-xs`}
          disabled={disabled} onClick={generate}
          aria-label="Gerar pseudônimo aleatório inspirado em autores brasileiros">
          🎲 Gerar pseudônimo
        </button>
      </div>
      <input id={id} {...FIELDS.checkPseudonym.displayName} value={value} disabled={disabled}
        onChange={(e) => { setHint(""); onChange(e.target.value.slice(0, 40)); }}
        autoComplete={autoComplete}
        autoCapitalize="off" autoCorrect="off" spellCheck={false}
        placeholder="Ex.: AssisCurioso_4821"
        className={`${inputCls} mt-1`} aria-describedby={`${id}-ajuda`} />
      <div id={`${id}-ajuda`} aria-live="polite" className="mt-1 text-xs">
        {hint && (
          <p className="text-[var(--dim)]">
            💡 {hint} É só um pseudônimo gerado em homenagem — não é a pessoa de
            verdade, e você pode editar ou gerar outro quantas vezes quiser.
          </p>
        )}
        {status.kind === "checking" && <p className="text-[var(--dim)]">Verificando disponibilidade…</p>}
        {status.kind === "available" && (
          <p className="font-medium text-emerald-700 dark:text-emerald-400">✓ Pseudônimo disponível.</p>
        )}
        {status.kind === "taken" && (
          <p className="text-[var(--danger)]">
            Esse pseudônimo já está em uso.{" "}
            {status.suggestion && (
              <button type="button" className="wiki-link"
                onClick={() => { setHint(""); onChange(status.suggestion as string); }}>
                Usar {status.suggestion}
              </button>
            )}{" "}
            ou gere outro no botão acima.
          </p>
        )}
        {status.kind === "unknown" && (
          <p className="text-[var(--dim)]">Não deu para verificar a disponibilidade agora; ela é conferida ao enviar.</p>
        )}
      </div>
    </div>
  );
}

// ---------- Senha: força, requisitos e mostrar/ocultar ----------

function passwordChecks(pw: string) {
  return {
    length: pw.length >= 10,
    lower: /[a-zà-öø-ÿ]/.test(pw),
    upper: /[A-ZÀ-ÖØ-Þ]/.test(pw),
    digit: /\d/.test(pw),
    symbol: /[^A-Za-zÀ-ÖØ-öø-ÿ0-9\s]/.test(pw),
  };
}

function passwordStrength(pw: string): { score: number; label: string } {
  if (!pw) return { score: 0, label: "" };
  const c = passwordChecks(pw);
  const classes = [c.lower, c.upper, c.digit, c.symbol].filter(Boolean).length;
  let score = 0;
  if (c.length) score++;
  if (pw.length >= 14) score++;
  if (classes >= 3) score++;
  if (classes === 4 || pw.length >= 20) score++;
  if (/^(.)\1+$/.test(pw) || /^(0123|1234|abcd|senha|password)/i.test(pw)) score = Math.min(score, 1);
  const label = score <= 1 ? "Fraca" : score === 2 ? "Razoável" : score === 3 ? "Boa" : "Forte";
  return { score, label };
}

function PasswordField({ id, label, value, onChange, autoComplete, showStrength }: {
  id: string; label: string; value: string; onChange: (v: string) => void;
  autoComplete: string; showStrength?: boolean;
}) {
  const [show, setShow] = useState(false);
  const strength = passwordStrength(value);
  const checks = passwordChecks(value);
  const barColors = ["bg-[var(--danger)]", "bg-[var(--danger)]", "bg-amber-500", "bg-emerald-500", "bg-emerald-600"];
  const requirements: [boolean, string][] = [
    [checks.length, "pelo menos 10 caracteres (obrigatório)"],
    [checks.lower && checks.upper, "letras maiúsculas e minúsculas"],
    [checks.digit, "um número"],
    [checks.symbol, "um símbolo (ex.: ! @ # ?)"],
  ];
  return (
    <div>
      <label htmlFor={id} className="font-medium">{label}</label>
      <div className="mt-1 flex">
        <input id={id} type={show ? "text" : "password"} value={value}
          onChange={(e) => onChange(e.target.value)}
          autoComplete={autoComplete} maxLength={200}
          className={`${inputCls} rounded-r-none`} />
        <button type="button" className={`${btnGhost} shrink-0 rounded-l-none border-l-0`}
          aria-pressed={show} aria-label={`${show ? "Ocultar" : "Mostrar"} ${label.toLowerCase()}`}
          onClick={() => setShow((s) => !s)}>
          {show ? "Ocultar" : "Mostrar"}
        </button>
      </div>
      {showStrength && value.length > 0 && (
        <div className="mt-2" aria-live="polite">
          <div className="flex items-center gap-2">
            <div className="flex flex-1 gap-1" role="img"
              aria-label={`Força da senha: ${strength.label}`}>
              {[1, 2, 3, 4].map((i) => (
                <span key={i} className={`h-1.5 flex-1 rounded-full ${
                  i <= Math.max(strength.score, 1) ? barColors[strength.score] : "bg-[var(--border-soft)]"
                }`} />
              ))}
            </div>
            <span className="text-xs font-medium">Força: {strength.label}</span>
          </div>
          <ul className="mt-1.5 space-y-0.5 text-xs text-[var(--dim)]">
            {requirements.map(([ok, text]) => (
              <li key={text} className={ok ? "text-emerald-700" : undefined}>
                {ok ? "✓" : "○"} {text}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-[var(--dim)]">
            Só o tamanho é obrigatório; os outros itens deixam a senha mais forte.
            Guardamos só uma impressão digital da senha (hash com salt), nunca a senha em si.
          </p>
        </div>
      )}
      {showStrength && value.length === 0 && (
        <p className="mt-1 text-xs text-[var(--dim)]">
          Pelo menos 10 caracteres. Misturar maiúsculas, números e símbolos deixa a senha mais forte.
        </p>
      )}
    </div>
  );
}

// ---------- App ----------

type ThemeMode = "system" | "light" | "dark";

export function App() {
  const [view, setView] = useState<View>(() => urlToView(window.location.pathname, window.location.search));
  const [searchText, setSearchText] = useState(() =>
    new URLSearchParams(window.location.search).get("q") ?? "");
  const [notice, setNotice] = useState("");
  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      const saved = window.localStorage.getItem("brasilpedia:theme");
      return saved === "light" || saved === "dark" ? saved : "system";
    } catch {
      return "system";
    }
  });
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", theme);
    try { window.localStorage.setItem("brasilpedia:theme", theme); } catch { /* sem storage */ }
  }, [theme]);
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.has("reset")) {
      url.searchParams.delete("reset");
      window.history.replaceState({}, "", "/redefinir-senha");
    }
  }, []);
  useEffect(() => {
    const onPop = () => {
      setView(urlToView(window.location.pathname, window.location.search));
      setNotice("");
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  const viewer = useSpaceViewer();
  const home = useQuery({ queryKey: ["home"], queryFn: () => api.getHome({}) });
  const me: Me = home.data?.me ?? null;
  const canContribute = home.data?.canContribute ?? false;
  const authMode = home.data?.authMode ?? "muse";
  const turnstileSiteKey = home.data?.turnstileSiteKey ?? "";
  const queryClient = useQueryClient();
  const logoutMut = useMutation({
    mutationFn: () => authApi.logout(),
    onSuccess: () => { queryClient.invalidateQueries(); nav({ kind: "home" }); },
    onError: (e) => setNotice(errText(e)),
  });

  const nav: Navigate = (v) => {
    setView(v);
    setNotice("");
    const targetUrl = viewToUrl(v);
    const currentUrl = window.location.pathname + window.location.search;
    if (currentUrl !== targetUrl) {
      window.history.pushState({}, "", targetUrl);
    }
  };
  useEffect(() => { window.scrollTo({ top: 0 }); }, [view]);

  const cycleTheme = () => {
    setTheme((t) => (t === "system" ? "light" : t === "light" ? "dark" : "system"));
  };
  const themeLabel = theme === "light" ? "☀️" : theme === "dark" ? "🌙" : "◐";
  const themeTitle = theme === "light"
    ? "Tema claro (toque para escuro)"
    : theme === "dark"
      ? "Tema escuro (toque para automático)"
      : "Tema automático (toque para claro)";

  const random = useMutation({
    mutationFn: () => api.randomArticle({}),
    onSuccess: ({ slug }) => {
      if (slug) nav({ kind: "article", slug, tab: "artigo" });
      else setNotice("Ainda não há artigos para sortear. Crie o primeiro!");
    },
    onError: (e) => setNotice(errText(e)),
  });

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    nav({ kind: "search", query: searchText.trim(), category: "" });
  };

  const presentCount = viewer?.present.length ?? 0;

  return (
    <AuthModeContext.Provider value={{ authMode, turnstileSiteKey }}>
    <div className="min-h-screen bg-[var(--bg)] text-[var(--text)]">
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <header className="sticky top-0 z-20 border-b border-[var(--border-soft)] bg-[var(--surface)] pt-safe">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2.5">
          <button type="button" onClick={() => nav({ kind: "home" })}
            className="font-serif text-xl leading-none" aria-label="Página inicial da Brasilpédia">
            Brasil<span className="text-[var(--accent)]">pédia</span>
          </button>
          <form onSubmit={submitSearch} className="order-3 flex w-full min-w-0 basis-full sm:order-2 sm:w-auto sm:basis-auto sm:flex-1" role="search">
            <label htmlFor="busca-topo" className="sr-only">Buscar na Brasilpédia</label>
            <input id="busca-topo" value={searchText} onChange={(e) => setSearchText(e.target.value)}
              placeholder="Buscar na Brasilpédia" className={`${inputCls} rounded-r-none`} />
            <button type="submit" className={`${btnPrimary} shrink-0 rounded-l-none`}>Buscar</button>
          </form>
          <nav className="order-2 ml-auto flex items-center gap-1 text-sm sm:order-3" aria-label="Navegação principal">
            <button type="button" className="px-2 py-1.5 wiki-link" onClick={() => random.mutate()}>Aleatório</button>
            <button type="button" onClick={cycleTheme} title={themeTitle} aria-label={themeTitle}
              className="rounded-sm border border-[var(--border-soft)] bg-[var(--box)] px-2 py-1 text-sm">
              {themeLabel}
            </button>
            {canContribute && (
              <button type="button" className={`${btnPrimary} ml-1`}
                onClick={() => nav({ kind: "edit", slug: null })}>Criar artigo</button>
            )}
            {authMode === "cloudflare" && !me && (
              <>
                <button type="button" className="px-2 py-1.5 wiki-link"
                  onClick={() => nav({ kind: "auth", mode: "login" })}>Entrar</button>
                <button type="button" className={`${btnPrimary} ml-1`}
                  onClick={() => nav({ kind: "auth", mode: "register" })}>Criar conta</button>
              </>
            )}
            {authMode === "cloudflare" && me && (
              <button type="button" className="px-2 py-1.5 wiki-link" disabled={logoutMut.isPending}
                onClick={() => logoutMut.mutate()}>Sair</button>
            )}
            {me && (
              <button type="button" onClick={() => nav({ kind: "profile" })}
                className="ml-1 flex items-center gap-1.5 rounded-full border border-[var(--border-soft)] bg-[var(--box)] py-1 pl-1 pr-2.5"
                aria-label={`Seu perfil: ${me.displayName}`}>
                <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[var(--accent)] text-xs font-bold text-[var(--on-accent)]">
                  {me.displayName.slice(0, 1).toUpperCase()}
                </span>
                <span className="max-w-28 truncate text-sm">{me.displayName}</span>
              </button>
            )}
          </nav>
        </div>
        <div className="border-t border-[var(--border-soft)]">
          <div className="mx-auto flex max-w-5xl flex-wrap gap-x-1 px-4 text-sm">
            {([
              ["Página principal", { kind: "home" } as View],
              ["Mudanças recentes", { kind: "recent" } as View],
              ["Artigos vigiados", { kind: "watchlist" } as View],
              ["Sobre", { kind: "help", page: "sobre" } as View],
              ["Regras", { kind: "help", page: "regras" } as View],
              ["Privacidade", { kind: "help", page: "privacidade" } as View],
              ["Licença CC BY-SA", { kind: "help", page: "licenca" } as View],
              ["Cargos", { kind: "help", page: "cargos" } as View],
            ]).map(([label, v]) => (
              <button key={label as string} type="button" onClick={() => nav(v as View)}
                className="whitespace-nowrap px-2 py-1.5 wiki-link">{label as string}</button>
            ))}
            {me && ROLE_RANK[me.role] >= ROLE_RANK.administrador && (
              <button type="button" onClick={() => nav({ kind: "admin" })}
                className="whitespace-nowrap px-2 py-1.5 font-medium wiki-link">Administração</button>
            )}
            {presentCount > 1 && (
              <span className="ml-auto whitespace-nowrap px-2 py-1.5 text-xs text-[var(--dim)]">
                {presentCount} pessoas aqui agora
              </span>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 pb-10">
        {notice && <ErrorNote message={notice} />}
        {home.isPending && view.kind === "home" && <p className="py-10 text-center text-[var(--dim)]">Carregando a wiki…</p>}
        {home.error && view.kind === "home" && <ErrorNote message={`Não foi possível carregar: ${errText(home.error)}`} />}

        {view.kind === "home" && home.data && (
          <HomeView home={home.data} nav={nav} canContribute={canContribute} />
        )}
        {view.kind === "article" && (
          <ArticleView key={view.slug} slug={view.slug} tab={view.tab} nav={nav} me={me} canContribute={canContribute} />
        )}
        {view.kind === "edit" && (
          <EditorView key={`${view.slug ?? "novo"}-${view.prefillTitle ?? ""}`}
            slug={view.slug} prefillTitle={view.prefillTitle} nav={nav} canContribute={canContribute} />
        )}
        {view.kind === "search" && (
          <SearchView key={`${view.query}|${view.category}`} query={view.query} category={view.category}
            nav={nav} canContribute={canContribute} />
        )}
        {view.kind === "recent" && home.isPending && (
          <p className="py-10 text-center text-[var(--dim)]">Carregando mudanças recentes…</p>
        )}
        {view.kind === "recent" && home.error && (
          <ErrorNote message={`Não foi possível carregar: ${errText(home.error)}`} />
        )}
        {view.kind === "recent" && home.data && <RecentView home={home.data} nav={nav} />}
        {view.kind === "watchlist" && <WatchlistView nav={nav} me={me} />}
        {view.kind === "profile" && <ProfileView me={me} nav={nav} canContribute={canContribute} />}
        {view.kind === "user" && <UserView userId={view.userId} nav={nav} />}
        {view.kind === "admin" && <AdminView nav={nav} />}
        {view.kind === "help" && <HelpView page={view.page} nav={nav} />}
        {view.kind === "revision" && <RevisionView revisionId={view.revisionId} nav={nav} me={me} />}
        {view.kind === "auth" && (
          <AuthView key={view.mode} mode={view.mode} resetToken={view.resetToken} nav={nav} />
        )}
      </main>

      <footer className="border-t border-[var(--border-soft)] bg-[var(--surface)] pb-safe">
        <div className="mx-auto max-w-5xl px-4 py-5 text-sm text-[var(--dim)]">
          <p>
            Todo o conteúdo da Brasilpédia está disponível sob a licença{" "}
            <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="wiki-link">
              Creative Commons Atribuição-CompartilhaIgual 4.0 Internacional (CC BY-SA 4.0)
            </a>
            , salvo indicação em contrário. Você pode compartilhar e adaptar, desde que dê o crédito
            aos contribuidores e distribua sob a mesma licença.
          </p>
          <p className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
            <button type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: "sobre" })}>Sobre</button>
            <button type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: "regras" })}>Liberdade criativa e regras</button>
            <button type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: "privacidade" })}>Privacidade</button>
            <button type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: "cargos" })}>Cargos de administração</button>
          </p>
        </div>
      </footer>
    </div>
    </AuthModeContext.Provider>
  );
}

// ---------- Página inicial ----------

function HomeView({ home, nav, canContribute }: { home: Home; nav: Navigate; canContribute: boolean }) {
  const { authMode } = useContext(AuthModeContext);
  const [q, setQ] = useState("");
  const suggestions = ["A história da sua cidade", "Um rio brasileiro", "Seu time do coração",
    "Uma receita de família", "Um jogo que marcou época", "Um bairro de São Paulo"];
  return (
    <div className="pt-5">
      <section className="border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-6 text-center">
        <h1 className="font-serif text-3xl font-normal sm:text-4xl">Bem-vindo(a) à Brasilpédia</h1>
        <p className="mt-1 font-serif text-lg italic text-[var(--dim)]">a enciclopédia livre do Brasil</p>
        <p className="mx-auto mt-2 max-w-2xl text-[var(--dim)]">
          A enciclopédia livre sobre <strong>qualquer assunto</strong>, escrita por quem quiser contribuir —
          com liberdade criativa, pseudônimo para proteger sua privacidade e conteúdo sob CC BY-SA 4.0.
        </p>
        <p className="mt-3 text-sm text-[var(--dim)]">
          {home.stats.articles} {home.stats.articles === 1 ? "artigo" : "artigos"} ·{" "}
          {home.stats.revisions} {home.stats.revisions === 1 ? "revisão" : "revisões"} ·{" "}
          {home.stats.contributors} {home.stats.contributors === 1 ? "colaborador" : "colaboradores"} ·{" "}
          {home.stats.categories} {home.stats.categories === 1 ? "categoria" : "categorias"}
        </p>
        <form className="mx-auto mt-4 flex max-w-xl" role="search"
          onSubmit={(e) => { e.preventDefault(); nav({ kind: "search", query: q.trim(), category: "" }); }}>
          <label htmlFor="busca-inicial" className="sr-only">Buscar um assunto</label>
          <input id="busca-inicial" value={q} onChange={(e) => setQ(e.target.value)}
            placeholder="Qual assunto você procura?" className={`${inputCls} rounded-r-none py-3 text-lg`} />
          <button type="submit" className={`${btnPrimary} shrink-0 rounded-l-none px-5`}>Buscar</button>
        </form>
        {canContribute && (
          <button type="button" className="mt-4 wiki-link text-sm"
            onClick={() => nav({ kind: "edit", slug: null })}>
            ✏️ Não achou? Crie o artigo você mesmo(a).
          </button>
        )}
      </section>

      {home.stats.articles === 0 ? (
        <section className="mt-5 border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-6">
          <h2 className="font-serif text-2xl font-normal">A wiki está em branco — por enquanto</h2>
          <p className="mt-2 text-[var(--dim)]">
            Nenhum artigo foi criado ainda. Vale qualquer assunto: história, ciência, esporte, cultura,
            o seu bairro, um hobby, uma biografia. Escolha uma ideia para começar ou invente a sua:
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            {suggestions.map((s) => (
              <button key={s} type="button" disabled={!canContribute && authMode !== "cloudflare"}
                onClick={() => nav(canContribute
                  ? { kind: "edit", slug: null, prefillTitle: s }
                  : { kind: "auth", mode: "register" })}
                className="rounded-full border border-[var(--border)] bg-[var(--box)] px-3 py-1.5 text-sm disabled:opacity-50">
                {s}
              </button>
            ))}
          </div>
          {!canContribute && (
            <p className="mt-4 text-sm text-[var(--dim)]">
              {authMode === "cloudflare" ? (
                <>
                  Para escrever o primeiro artigo,{" "}
                  <button type="button" className="wiki-link" onClick={() => nav({ kind: "auth", mode: "register" })}>
                    crie uma conta gratuita
                  </button>{" "}
                  — você contribui sob pseudônimo.
                </>
              ) : (
                "Você está em modo de leitura. Quem compartilhou a wiki pode liberar seu acesso de edição."
              )}
            </p>
          )}
        </section>
      ) : (
        <div className="mt-5 grid gap-5 lg:grid-cols-5">
          <section className="border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-4 lg:col-span-3">
            {home.featured && (
              <>
                <h2 className="border-b border-[var(--border-soft)] pb-2 font-serif text-xl font-normal">
                  Artigo em destaque
                </h2>
                <a href="#" className="wiki-link mt-3 block font-serif text-2xl"
                  onClick={(e) => { e.preventDefault(); if (home.featured) nav({ kind: "article", slug: home.featured.slug, tab: "artigo" }); }}>
                  {home.featured.title}
                </a>
                {home.featured.summary && <p className="mt-1 text-[var(--dim)]">{home.featured.summary}</p>}
                <p className="mt-1 text-xs text-[var(--dim)]">
                  {home.featured.category} · editado em {fmtDate(home.featured.updatedAt)}
                </p>
              </>
            )}
            <h2 className="mt-6 border-b border-[var(--border-soft)] pb-2 font-serif text-xl font-normal">
              Artigos recentes
            </h2>
            <ul>{home.recent.map((c) => <ArticleListItem key={c.id} card={c} nav={nav} />)}</ul>
          </section>
          <div className="space-y-5 lg:col-span-2">
            <section className="border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-4">
              <h2 className="border-b border-[var(--border-soft)] pb-2 font-serif text-xl font-normal">Categorias</h2>
              <div className="mt-3 flex flex-wrap gap-2">
                {home.categories.map((c) => (
                  <button key={c.name} type="button"
                    onClick={() => nav({ kind: "search", query: "", category: c.name })}
                    className="rounded-full border border-[var(--border)] bg-[var(--box)] px-3 py-1.5 text-sm">
                    {c.name} <span className="text-[var(--dim)]">({c.count})</span>
                  </button>
                ))}
              </div>
            </section>
            <section className="border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-4">
              <h2 className="border-b border-[var(--border-soft)] pb-2 font-serif text-xl font-normal">
                Mudanças recentes
              </h2>
              <ul className="mt-2 space-y-2 text-sm">
                {home.recentChanges.slice(0, 8).map((r) => (
                  <li key={r.revisionId}>
                    <a href="#" className="wiki-link"
                      onClick={(e) => { e.preventDefault(); nav({ kind: "article", slug: r.slug, tab: "artigo" }); }}>
                      {r.title}
                    </a>{" "}
                    <span className="text-[var(--dim)]">
                      — {r.editSummary} · {r.editorName} · {fmtDateTime(r.createdAt)}
                    </span>
                  </li>
                ))}
              </ul>
              <button type="button" className="mt-3 text-sm wiki-link" onClick={() => nav({ kind: "recent" })}>
                Ver todas as mudanças →
              </button>
            </section>
          </div>
        </div>
      )}

      <section className="mt-5 grid gap-5 sm:grid-cols-3">
        {([
          ["🎨 Liberdade criativa", "Qualquer assunto, qualquer estilo. Sem pauta obrigatória: a wiki é de quem escreve nela.", "regras"],
          ["🕶️ Privacidade", "Você contribui sob pseudônimo. Seu nome real nunca aparece; você controla o que o perfil mostra.", "privacidade"],
          ["⚖️ CC BY-SA 4.0", "Compartilhe e adapte livremente, com crédito aos autores e sob a mesma licença.", "licenca"],
        ] as [string, string, HelpPage][]).map(([title, text, page]) => (
          <button key={page} type="button" onClick={() => nav({ kind: "help", page })}
            className="border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-4 text-left">
            <span className="font-serif text-lg">{title}</span>
            <span className="mt-1 block text-sm text-[var(--dim)]">{text}</span>
            <span className="mt-2 block text-sm wiki-link">Saiba mais →</span>
          </button>
        ))}
      </section>
    </div>
  );
}

function RecentView({ home, nav }: { home: Home; nav: Navigate }) {
  return (
    <div className="pt-5">
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">Mudanças recentes</h1>
      {home.recentChanges.length === 0 ? (
        <p className="py-6 text-[var(--dim)]">Nenhuma edição ainda. A primeira pode ser a sua.</p>
      ) : (
        <ul className="mt-2 divide-y divide-[var(--border-soft)]">
          {home.recentChanges.map((r) => (
            <li key={r.revisionId} className="py-3">
              <a href="#" className="wiki-link font-serif text-lg"
                onClick={(e) => { e.preventDefault(); nav({ kind: "article", slug: r.slug, tab: "artigo" }); }}>
                {r.title}
              </a>
              <p className="text-sm text-[var(--dim)]">
                {r.editSummary} · por {r.editorName} · {fmtDateTime(r.createdAt)} ·{" "}
                <a href="#" className="wiki-link"
                  onClick={(e) => { e.preventDefault(); nav({ kind: "revision", revisionId: r.revisionId }); }}>
                  ver esta revisão
                </a>
              </p>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function SearchView({ query, category, nav, canContribute }: {
  query: string; category: string; nav: Navigate; canContribute: boolean;
}) {
  const search = useQuery({
    queryKey: ["search", query, category],
    queryFn: () => api.searchArticles({ query, category }),
  });
  return (
    <div className="pt-5">
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">
        {category ? `Categoria: ${category}` : query ? `Resultados para “${query}”` : "Todos os artigos"}
      </h1>
      {search.isPending && <p className="py-6 text-[var(--dim)]">Buscando…</p>}
      {search.error && <ErrorNote message={errText(search.error)} />}
      {search.data && search.data.results.length === 0 && (
        <div className="py-6">
          <p className="text-[var(--dim)]">
            {query
              ? <>Nenhum artigo encontrado para <strong>“{query}”</strong>.</>
              : "Nenhum artigo nesta categoria ainda."}
          </p>
          {canContribute && query && (
            <button type="button" className={`${btnPrimary} mt-4`}
              onClick={() => nav({ kind: "edit", slug: null, prefillTitle: query })}>
              Criar o artigo “{query}”
            </button>
          )}
        </div>
      )}
      {search.data && search.data.results.length > 0 && (
        <>
          <p className="mt-3 text-sm text-[var(--dim)]">
            {search.data.results.length} {search.data.results.length === 1 ? "artigo encontrado" : "artigos encontrados"}
          </p>
          <ul>{search.data.results.map((c) => <ArticleListItem key={c.id} card={c} nav={nav} />)}</ul>
        </>
      )}
    </div>
  );
}

function WatchlistView({ nav, me }: { nav: Navigate; me: Me }) {
  const watch = useQuery({ queryKey: ["watchlist"], queryFn: () => api.listWatchlist({}) });
  return (
    <div className="pt-5">
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">Artigos vigiados</h1>
      {!me && <p className="py-6 text-[var(--dim)]">Entre com acesso de edição para vigiar artigos.</p>}
      {me && watch.isPending && <p className="py-6 text-[var(--dim)]">Carregando…</p>}
      {me && watch.error && <ErrorNote message={errText(watch.error)} />}
      {me && watch.data && watch.data.articles.length === 0 && (
        <p className="py-6 text-[var(--dim)]">
          Você ainda não vigia nenhum artigo. Abra um artigo e toque em “Vigiar” para acompanhar as edições dele aqui.
        </p>
      )}
      {me && watch.data && watch.data.articles.length > 0 && (
        <ul>{watch.data.articles.map((c) => <ArticleListItem key={c.id} card={c} nav={nav} />)}</ul>
      )}
    </div>
  );
}

// ---------- Artigo ----------

function ArticleView({ slug, tab, nav, me, canContribute }: {
  slug: string; tab: "artigo" | "discussao" | "historico";
  nav: Navigate; me: Me; canContribute: boolean;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [fontScale, setFontScale] = useState<number>(() => {
    try {
      const n = Number(window.localStorage.getItem("brasilpedia:fontScale"));
      return n >= 0.85 && n <= 1.35 ? n : 1;
    } catch { return 1; }
  });
  useEffect(() => {
    document.documentElement.style.setProperty("--article-font-scale", String(fontScale));
    try { window.localStorage.setItem("brasilpedia:fontScale", String(fontScale)); } catch { /* sem storage */ }
  }, [fontScale]);
  const articleQ = useQuery({ queryKey: ["article", slug], queryFn: () => api.getArticle({ slug }) });
  const invalidate = () => queryClient.invalidateQueries();

  const watchMut = useMutation({
    mutationFn: () => api.toggleWatch({ slug }),
    onSuccess: invalidate, onError: (e) => setError(errText(e)),
  });
  const protectionMut = useMutation({
    mutationFn: (protection: "open" | "semi" | "full") => api.setProtection({ slug, protection }),
    onSuccess: invalidate, onError: (e) => setError(errText(e)),
  });
  const statusMut = useMutation({
    mutationFn: (status: "published" | "deleted") => api.setArticleStatus({ slug, status }),
    onSuccess: (_d, status) => {
      invalidate();
      if (status === "deleted") nav({ kind: "home" });
    },
    onError: (e) => setError(errText(e)),
  });

  if (articleQ.isPending) return <p className="py-10 text-center text-[var(--dim)]">Carregando artigo…</p>;
  if (articleQ.error) return <ErrorNote message={errText(articleQ.error)} />;
  const data = articleQ.data;
  if (!data) return null;

  if (!data.found || !data.article) {
    const titleGuess = slug.replace(/-/g, " ");
    return (
      <div className="pt-8">
        <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal capitalize">{titleGuess}</h1>
        <p className="mt-4 text-[var(--dim)]">
          Este artigo ainda não existe na Brasilpédia. Que tal ser a primeira pessoa a escrevê-lo?
        </p>
        {canContribute ? (
          <button type="button" className={`${btnPrimary} mt-4`}
            onClick={() => nav({ kind: "edit", slug: null, prefillTitle: titleGuess })}>
            Criar este artigo
          </button>
        ) : (
          <p className="mt-4 text-sm text-[var(--dim)]">Você está em modo de leitura.</p>
        )}
      </div>
    );
  }

  const a = data.article;
  const myRole = me?.role ?? null;
  const toc = extractToc(a.content);
  const tabs: [typeof tab, string][] = [
    ["artigo", "Artigo"],
    ["discussao", `Discussão (${data.commentCount})`],
    ["historico", `Histórico (${data.revisionCount})`],
  ];

  return (
    <div className="pt-4">
      <div className="no-print flex flex-wrap items-end justify-between gap-2">
        <div role="tablist" aria-label="Abas do artigo" className="flex">
          {tabs.map(([t, label]) => (
            <button key={t} type="button" role="tab" aria-selected={tab === t}
              onClick={() => nav({ kind: "article", slug, tab: t })}
              className={`border px-3 py-1.5 text-sm ${
                tab === t
                  ? "border-b-[var(--surface)] bg-[var(--surface)] font-medium text-[var(--text)]"
                  : "border-transparent bg-[var(--box)] wiki-link"
              }`}>
              {label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 pb-1">
          {tab === "artigo" && (
            <div className="flex items-center rounded-sm border border-[var(--border-soft)] bg-[var(--box)] text-xs" aria-label="Tamanho da fonte">
              <button type="button" className="px-2 py-1" title="Diminuir fonte"
                onClick={() => setFontScale((s) => Math.max(0.85, Number((s - 0.1).toFixed(2))))}>A-</button>
              <button type="button" className="border-x border-[var(--border-soft)] px-2 py-1" title="Tamanho padrão"
                onClick={() => setFontScale(1)}>A</button>
              <button type="button" className="px-2 py-1" title="Aumentar fonte"
                onClick={() => setFontScale((s) => Math.min(1.35, Number((s + 0.1).toFixed(2))))}>A+</button>
            </div>
          )}
          {tab === "artigo" && (
            <button type="button" className={btnGhost} onClick={() => window.print()}>
              🖨 Imprimir / PDF
            </button>
          )}
          {canContribute && data.canEdit && (
            <button type="button" className={btnPrimary}
              onClick={() => nav({ kind: "edit", slug })}>✏️ Editar</button>
          )}
          {canContribute && !data.canEdit && (
            <span className="text-sm text-[var(--dim)]" title="Artigo protegido">
              🔒 Edição restrita — sugira na Discussão
            </span>
          )}
          {me && canContribute && (
            <button type="button" className={btnGhost} disabled={watchMut.isPending}
              onClick={() => watchMut.mutate()}>
              {data.watching ? "★ Vigiando" : "☆ Vigiar"}
            </button>
          )}
        </div>
      </div>

      <article className="border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-5 sm:px-7">
        <ErrorNote message={error} />
        {a.status === "deleted" && (
          <p className="mb-4 border border-[var(--danger)] bg-[var(--warn-bg)] px-3 py-2 text-sm">
            Este artigo está <strong>excluído</strong> e só administradores o veem.{" "}
            <button type="button" className="wiki-link" disabled={statusMut.isPending}
              onClick={() => statusMut.mutate("published")}>Restaurar artigo</button>
          </p>
        )}

        {tab === "artigo" && (
          <>
            <h1 className="border-b border-[var(--border)] pb-2 font-serif text-4xl font-normal">{a.title}</h1>
            <p className="mt-2 flex flex-wrap items-center gap-2 text-sm text-[var(--dim)]">
              <span>Da Brasilpédia, a enciclopédia livre do Brasil</span>
              <ProtectionBadge protection={a.protection} />
            </p>
            <div className="mt-4 gap-6 lg:flex lg:flex-row-reverse">
              <aside className="mb-4 shrink-0 border border-[var(--border-soft)] bg-[var(--box)] px-4 py-3 text-sm lg:mb-0 lg:w-64">
                <p className="font-serif text-base font-bold">{a.title}</p>
                <dl className="mt-2 space-y-1.5">
                  <div><dt className="inline font-medium">Categoria: </dt>
                    <dd className="inline">
                      <a href={`/busca?categoria=${encodeURIComponent(a.category)}`} className="wiki-link"
                        onClick={(e) => { e.preventDefault(); nav({ kind: "search", query: "", category: a.category }); }}>
                        {a.category}
                      </a>
                    </dd></div>
                  {a.tags && <div><dt className="inline font-medium">Etiquetas: </dt><dd className="inline">{a.tags}</dd></div>}
                  <div><dt className="inline font-medium">Criado em: </dt><dd className="inline">{fmtDate(a.createdAt)}</dd></div>
                  <div><dt className="inline font-medium">Última edição: </dt><dd className="inline">{fmtDate(a.updatedAt)}</dd></div>
                  <div><dt className="inline font-medium">Revisões: </dt><dd className="inline">{data.revisionCount}</dd></div>
                  <div><dt className="inline font-medium">Contribuidores: </dt>
                    <dd className="inline">{data.contributors.join(", ") || "—"}</dd></div>
                </dl>
              </aside>
              <div className="min-w-0 flex-1">
                {a.summary && <p className="article-body mb-4 text-lg">{a.summary}</p>}
                {toc.length >= 2 && (
                  <nav aria-label="Sumário do artigo"
                    className="mb-5 inline-block min-w-56 max-w-full border border-[var(--border-soft)] bg-[var(--box)] px-4 py-3 text-sm">
                    <p className="font-bold">Conteúdo</p>
                    <ol className="mt-1.5 space-y-1">
                      {toc.map((item) => (
                        <li key={item.id} className={item.level === 3 ? "pl-4" : undefined}>
                          <a href={`#${item.id}`} className="wiki-link"
                            onClick={(e) => {
                              e.preventDefault();
                              document.getElementById(item.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
                            }}>
                            {item.text}
                          </a>
                        </li>
                      ))}
                    </ol>
                  </nav>
                )}
                <ArticleBody content={a.content} nav={nav} existingSlugs={data.existingSlugs} />
              </div>
            </div>
            <footer className="mt-8 border-t border-[var(--border-soft)] pt-3 text-sm text-[var(--dim)]">
              <p>
                Esta página foi editada pela última vez em {fmtDateTime(a.updatedAt)}. Conteúdo disponível
                sob <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="wiki-link">CC BY-SA 4.0</a>;
                atribuição aos contribuidores: {data.contributors.join(", ") || "—"} (veja o{" "}
                <a href="#" className="wiki-link"
                  onClick={(e) => { e.preventDefault(); nav({ kind: "article", slug, tab: "historico" }); }}>
                  histórico
                </a>).
              </p>
            </footer>
          </>
        )}

        {tab === "discussao" && (
          <Discussion slug={slug} title={a.title} nav={nav} me={me} canContribute={canContribute} />
        )}
        {tab === "historico" && (
          <History slug={slug} title={a.title} nav={nav} me={me} />
        )}
      </article>

      {myRole && ROLE_RANK[myRole] >= ROLE_RANK.revisor && (
        <section className="mt-4 border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-4">
          <h2 className="font-serif text-lg">Ferramentas de moderação</h2>
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
            <label htmlFor="protecao" className="font-medium">Proteção do artigo</label>
            <select id="protecao" value={a.protection} disabled={protectionMut.isPending}
              onChange={(e) => protectionMut.mutate(e.target.value as "open" | "semi" | "full")}
              className="rounded-sm border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5">
              <option value="open">Aberta (qualquer editor)</option>
              <option value="semi">Semiprotegida (revisor+)</option>
              {ROLE_RANK[myRole] >= ROLE_RANK.administrador && (
                <option value="full">Protegida (administrador+)</option>
              )}
            </select>
            {ROLE_RANK[myRole] >= ROLE_RANK.administrador && a.status === "published" && (
              confirmDelete ? (
                <span className="flex items-center gap-2">
                  Excluir este artigo?
                  <button type="button" className="rounded-sm bg-[var(--danger)] px-3 py-1.5 font-medium text-white"
                    disabled={statusMut.isPending} onClick={() => statusMut.mutate("deleted")}>
                    Sim, excluir
                  </button>
                  <button type="button" className={btnGhost} onClick={() => setConfirmDelete(false)}>Cancelar</button>
                </span>
              ) : (
                <button type="button" className="text-[var(--danger)] underline"
                  onClick={() => setConfirmDelete(true)}>Excluir artigo</button>
              )
            )}
          </div>
          <p className="mt-2 text-xs text-[var(--dim)]">
            Excluir não apaga o histórico: administradores podem restaurar o artigo depois.
          </p>
        </section>
      )}
    </div>
  );
}

function Discussion({ slug, title, nav, me, canContribute }: {
  slug: string; title: string; nav: Navigate; me: Me; canContribute: boolean;
}) {
  const queryClient = useQueryClient();
  const [body, setBody] = useState("");
  const [license, setLicense] = useState(false);
  const [error, setError] = useState("");
  const commentsQ = useQuery({ queryKey: ["comments", slug], queryFn: () => api.listComments({ slug }) });

  const addMut = useMutation({
    mutationFn: () => api.addComment({ slug, body: body.trim(), licenseAccepted: true }),
    onSuccess: () => { setBody(""); setLicense(false); setError(""); queryClient.invalidateQueries(); },
    onError: (e) => setError(errText(e)),
  });
  const delMut = useMutation({
    mutationFn: (commentId: number) => api.deleteComment({ commentId }),
    onSuccess: () => queryClient.invalidateQueries(),
    onError: (e) => setError(errText(e)),
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!body.trim()) { setError("Escreva um comentário antes de publicar."); return; }
    if (!license) { setError("Confirme a licença CC BY-SA 4.0 para publicar."); return; }
    addMut.mutate();
  };

  return (
    <div>
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">
        Discussão: {title}
      </h1>
      <p className="mt-2 text-sm text-[var(--dim)]">
        Página para conversar sobre o artigo: sugestões, fontes, discordâncias e ideias de melhoria.
        Seja gentil — liberdade criativa também é respeitar quem escreve.
      </p>
      <ErrorNote message={error} />
      {commentsQ.isPending && <p className="py-4 text-[var(--dim)]">Carregando comentários…</p>}
      {commentsQ.error && <ErrorNote message={errText(commentsQ.error)} />}
      {commentsQ.data && commentsQ.data.comments.length === 0 && (
        <p className="py-4 text-[var(--dim)]">Nenhum comentário ainda. Comece a conversa!</p>
      )}
      <ul className="mt-2 divide-y divide-[var(--border-soft)]">
        {commentsQ.data?.comments.map((c) => (
          <li key={c.id} className="py-3">
            {c.deleted ? (
              <p className="text-sm italic text-[var(--dim)]">Comentário removido.</p>
            ) : (
              <>
                <p className="whitespace-pre-wrap">{c.body}</p>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  —{" "}
                  <a href="#" className="wiki-link"
                    onClick={(e) => { e.preventDefault(); nav({ kind: "user", userId: c.authorId }); }}>
                    {c.authorName}
                  </a>{" "}
                  · {fmtDateTime(c.createdAt)}
                  {(c.mine || (me && ROLE_RANK[me.role] >= ROLE_RANK.revisor)) && (
                    <>
                      {" · "}
                      <button type="button" className="text-[var(--danger)] underline"
                        disabled={delMut.isPending} onClick={() => delMut.mutate(c.id)}>
                        remover
                      </button>
                    </>
                  )}
                </p>
              </>
            )}
          </li>
        ))}
      </ul>

      {canContribute ? (
        <form onSubmit={submit} className="mt-5 border-t border-[var(--border-soft)] pt-4">
          <label htmlFor="novo-comentario" className="font-medium">Novo comentário</label>
          <textarea id="novo-comentario" {...FIELDS.addComment.body} value={body}
            onChange={(e) => setBody(e.target.value)} rows={4}
            placeholder="Sua sugestão, fonte ou opinião sobre o artigo…"
            className={`${inputCls} mt-2`} />
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={license} onChange={(e) => setLicense(e.target.checked)}
              className="mt-1 h-4 w-4" />
            <span>
              Concordo em licenciar meu comentário sob{" "}
              <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="wiki-link">CC BY-SA 4.0</a>.
            </span>
          </label>
          <button type="submit" className={`${btnPrimary} mt-3`} disabled={addMut.isPending}>
            {addMut.isPending ? "Publicando…" : "Publicar comentário"}
          </button>
        </form>
      ) : (
        <p className="mt-5 text-sm text-[var(--dim)]">Você está em modo de leitura e não pode comentar.</p>
      )}
    </div>
  );
}

function History({ slug, title, nav, me }: { slug: string; title: string; nav: Navigate; me: Me }) {
  const historyQ = useQuery({ queryKey: ["history", slug], queryFn: () => api.getHistory({ slug }) });
  return (
    <div>
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">
        Histórico de “{title}”
      </h1>
      <p className="mt-2 text-sm text-[var(--dim)]">
        Todas as revisões ficam guardadas — é assim que a atribuição CC BY-SA 4.0 funciona:
        cada autor aparece aqui, sob pseudônimo.
      </p>
      {historyQ.isPending && <p className="py-4 text-[var(--dim)]">Carregando histórico…</p>}
      {historyQ.error && <ErrorNote message={errText(historyQ.error)} />}
      <ul className="mt-2 divide-y divide-[var(--border-soft)]">
        {historyQ.data?.revisions.map((r, i) => (
          <li key={r.id} className="py-3 text-sm">
            <a href="#" className="wiki-link"
              onClick={(e) => { e.preventDefault(); nav({ kind: "revision", revisionId: r.id }); }}>
              {fmtDateTime(r.createdAt)}
            </a>
            {i === 0 && <span className="ml-2 rounded-full bg-[var(--box)] px-2 py-0.5 text-xs">atual</span>}
            {" · "}
            <a href="#" className="wiki-link"
              onClick={(e) => { e.preventDefault(); nav({ kind: "user", userId: r.editorId }); }}>
              {r.editorName}
            </a>
            <span className="text-[var(--dim)]"> · {r.editSummary} · {r.size.toLocaleString("pt-BR")} caracteres</span>
          </li>
        ))}
      </ul>
      {me && ROLE_RANK[me.role] >= ROLE_RANK.revisor && (
        <p className="mt-3 text-xs text-[var(--dim)]">
          Como {ROLE_LABEL[me.role].toLowerCase()}, você pode reverter o artigo abrindo uma revisão antiga.
        </p>
      )}
    </div>
  );
}

function RevisionView({ revisionId, nav, me }: { revisionId: number; nav: Navigate; me: Me }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const [showDiff, setShowDiff] = useState(false);
  const revQ = useQuery({
    queryKey: ["revision", revisionId],
    queryFn: () => api.getRevision({ revisionId }),
  });
  const historyQ = useQuery({
    queryKey: ["history", revQ.data?.slug ?? ""],
    queryFn: () => api.getHistory({ slug: revQ.data?.slug ?? "" }),
    enabled: !!revQ.data?.slug,
  });
  const idx = historyQ.data?.revisions.findIndex((x) => x.id === revisionId) ?? -1;
  const prevId = idx >= 0 ? historyQ.data?.revisions[idx + 1]?.id : undefined;
  const prevQ = useQuery({
    queryKey: ["revision", prevId ?? 0],
    queryFn: () => api.getRevision({ revisionId: prevId ?? 0 }),
    enabled: showDiff && typeof prevId === "number",
  });
  const revertMut = useMutation({
    mutationFn: () => api.revertArticle({ revisionId }),
    onSuccess: ({ slug }) => { queryClient.invalidateQueries(); nav({ kind: "article", slug, tab: "artigo" }); },
    onError: (e) => setError(errText(e)),
  });
  if (revQ.isPending) return <p className="py-10 text-center text-[var(--dim)]">Carregando revisão…</p>;
  if (revQ.error) return <ErrorNote message={errText(revQ.error)} />;
  const r = revQ.data;
  if (!r) return null;
  const diffLines = showDiff && prevQ.data ? computeLineDiff(prevQ.data.content, r.content) : null;
  const added = diffLines ? diffLines.filter((l) => l.kind === "add").length : 0;
  const removed = diffLines ? diffLines.filter((l) => l.kind === "del").length : 0;
  return (
    <div className="pt-5">
      <p className="border border-[var(--warn-border)] bg-[var(--warn-bg)] px-4 py-3 text-sm">
        Você está vendo uma <strong>revisão</strong> de{" "}
        <a href={`/artigo/${encodeURIComponent(r.slug)}`} className="wiki-link"
          onClick={(e) => { e.preventDefault(); nav({ kind: "article", slug: r.slug, tab: "artigo" }); }}>
          {r.title}
        </a>
        , de {fmtDateTime(r.createdAt)}, por {r.editorName} ({r.editSummary}).
        {r.isCurrent ? " Esta é a revisão atual." : " Ela pode diferir da versão atual."}
      </p>
      <ErrorNote message={error} />
      <div className="mt-4 flex flex-wrap gap-2">
        {typeof prevId === "number" && (
          <button type="button" className={btnGhost} onClick={() => setShowDiff((d) => !d)}>
            {showDiff ? "Ver texto renderizado" : "± Comparar com a revisão anterior"}
          </button>
        )}
        {me && ROLE_RANK[me.role] >= ROLE_RANK.revisor && !r.isCurrent && (
          <button type="button" className={btnGhost} disabled={revertMut.isPending}
            onClick={() => revertMut.mutate()}>
            ↩ Reverter o artigo para esta revisão
          </button>
        )}
        <button type="button" className={btnGhost}
          onClick={() => nav({ kind: "article", slug: r.slug, tab: "historico" })}>
          Ver histórico completo
        </button>
      </div>
      {showDiff ? (
        <section className="mt-4 border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm">
            <h1 className="font-serif text-xl font-normal">Alterações nesta revisão</h1>
            {diffLines && (
              <span className="text-xs text-[var(--dim)]">
                <strong className="diff-line-add px-1.5 py-0.5">+{added}</strong>{" "}
                <strong className="diff-line-del px-1.5 py-0.5">-{removed}</strong>
              </span>
            )}
          </div>
          {prevQ.isPending && <p className="py-4 text-sm text-[var(--dim)]">Calculando diferenças…</p>}
          {prevQ.error && <ErrorNote message={errText(prevQ.error)} />}
          {diffLines && (
            <div className="overflow-x-auto border border-[var(--border-soft)] mono-code text-xs leading-relaxed">
              {diffLines.map((line, i) => (
                <div key={i} className={`whitespace-pre-wrap px-2 py-0.5 ${
                  line.kind === "add" ? "diff-line-add" : line.kind === "del" ? "diff-line-del" : "text-[var(--dim)]"
                }`}>
                  <span className="mr-2 inline-block w-3 select-none opacity-70">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                  </span>
                  {line.text || " "}
                </div>
              ))}
            </div>
          )}
        </section>
      ) : (
        <article className="mt-4 border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-5 sm:px-7">
          <h1 className="border-b border-[var(--border)] pb-2 font-serif text-4xl font-normal">{r.title}</h1>
          {r.summary && <p className="article-body mt-4 text-lg">{r.summary}</p>}
          <div className="mt-4">
            <ArticleBody content={r.content} nav={nav} existingSlugs={[]} />
          </div>
        </article>
      )}
    </div>
  );
}

// ---------- Editor ----------

function EditorView({ slug, prefillTitle, nav, canContribute }: {
  slug: string | null; prefillTitle?: string; nav: Navigate; canContribute: boolean;
}) {
  const articleQ = useQuery({
    queryKey: ["article", slug],
    queryFn: () => api.getArticle({ slug: slug ?? "" }),
    enabled: slug !== null,
  });
  const { authMode } = useContext(AuthModeContext);
  if (!canContribute) {
    return (
      <div className="pt-8">
        <h1 className="font-serif text-3xl font-normal">Modo de leitura</h1>
        <p className="mt-3 text-[var(--dim)]">
          {authMode === "cloudflare"
            ? "Você pode ler tudo sem conta. Para criar ou editar artigos, entre ou crie uma conta gratuita — leva um minuto e você contribui sob pseudônimo."
            : "Você pode ler tudo, mas para criar ou editar artigos é preciso acesso de edição. Peça a quem compartilhou a Brasilpédia com você."}
        </p>
        {authMode === "cloudflare" && (
          <div className="mt-4 flex gap-3">
            <button type="button" className={btnPrimary} onClick={() => nav({ kind: "auth", mode: "register" })}>
              Criar conta
            </button>
            <button type="button" className={btnGhost} onClick={() => nav({ kind: "auth", mode: "login" })}>
              Já tenho conta
            </button>
          </div>
        )}
      </div>
    );
  }
  if (slug !== null) {
    if (articleQ.isPending) return <p className="py-10 text-center text-[var(--dim)]">Carregando artigo para editar…</p>;
    if (articleQ.error) return <ErrorNote message={errText(articleQ.error)} />;
    const a = articleQ.data?.article;
    if (!a) return <ErrorNote message="Artigo não encontrado." />;
    if (!articleQ.data?.canEdit) {
      return (
        <div className="pt-8">
          <h1 className="font-serif text-3xl font-normal">🔒 Artigo protegido</h1>
          <p className="mt-3 text-[var(--dim)]">
            “{a.title}” está {a.protection === "semi" ? "semiprotegido (revisores ou superiores)" : "protegido (administradores)"}.
            Sugira sua mudança na página de discussão do artigo.
          </p>
          <button type="button" className={`${btnPrimary} mt-4`}
            onClick={() => nav({ kind: "article", slug: a.slug, tab: "discussao" })}>
            Ir para a discussão
          </button>
        </div>
      );
    }
    return (
      <EditorForm key={a.slug} nav={nav} slug={a.slug}
        initial={{ title: a.title, summary: a.summary, category: a.category, tags: a.tags, content: a.content }} />
    );
  }
  return (
    <EditorForm nav={nav} slug={null}
      initial={{ title: prefillTitle ?? "", summary: "", category: "Geral", tags: "", content: "" }} />
  );
}

interface EditorDraft {
  title: string; summary: string; category: string; tags: string;
  content: string; editSummary: string; savedAt: number;
}

function EditorForm({ nav, slug, initial }: {
  nav: Navigate; slug: string | null;
  initial: { title: string; summary: string; category: string; tags: string; content: string };
}) {
  const queryClient = useQueryClient();
  const draftKey = `brasilpedia:draft:${slug ?? "novo"}`;
  const [title, setTitle] = useState(initial.title);
  const [summary, setSummary] = useState(initial.summary);
  const [category, setCategory] = useState(initial.category);
  const [tags, setTags] = useState(initial.tags);
  const [content, setContent] = useState(initial.content);
  const [editSummary, setEditSummary] = useState("");
  const [license, setLicense] = useState(false);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [savedDraft, setSavedDraft] = useState<EditorDraft | null>(() => {
    try {
      const raw = window.localStorage.getItem(draftKey);
      if (!raw) return null;
      const d = JSON.parse(raw) as EditorDraft;
      const differs = d.title !== initial.title || d.summary !== initial.summary
        || d.content !== initial.content || d.category !== initial.category || d.tags !== initial.tags;
      return differs && (d.title || d.content) ? d : null;
    } catch { return null; }
  });
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const { authMode } = useContext(AuthModeContext);
  const textRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const dirty = title !== initial.title || summary !== initial.summary
      || content !== initial.content || category !== initial.category
      || tags !== initial.tags || editSummary !== "";
    if (!dirty) return;
    const timer = window.setTimeout(() => {
      try {
        const now = Date.now();
        const payload: EditorDraft = { title, summary, category, tags, content, editSummary, savedAt: now };
        window.localStorage.setItem(draftKey, JSON.stringify(payload));
        setDraftSavedAt(now);
      } catch { /* quota/storage indisponível */ }
    }, 800);
    return () => window.clearTimeout(timer);
  }, [title, summary, category, tags, content, editSummary, draftKey, initial.title, initial.summary, initial.category, initial.tags, initial.content]);

  const clearDraft = () => {
    try { window.localStorage.removeItem(draftKey); } catch { /* sem storage */ }
    setSavedDraft(null);
    setDraftSavedAt(null);
  };

  const restoreDraft = () => {
    if (!savedDraft) return;
    setTitle(savedDraft.title);
    setSummary(savedDraft.summary);
    setCategory(savedDraft.category || "Geral");
    setTags(savedDraft.tags);
    setContent(savedDraft.content);
    setEditSummary(savedDraft.editSummary ?? "");
    setSavedDraft(null);
  };

  const saveMut = useMutation({
    mutationFn: async () => {
      const payload = {
        title: title.trim(), summary: summary.trim(), category: category.trim() || "Geral",
        tags: tags.trim(), content: content.trim(), licenseAccepted: true as const,
      };
      return slug === null
        ? await api.createArticle(payload)
        : await api.updateArticle({ slug, ...payload, editSummary: editSummary.trim() });
    },
    onSuccess: ({ slug: newSlug }) => {
      clearDraft();
      queryClient.invalidateQueries();
      nav({ kind: "article", slug: newSlug, tab: "artigo" });
    },
    onError: (e) => setError(errText(e)),
  });

  const insert = (before: string, after = "", placeholder = "texto") => {
    const el = textRef.current;
    const start = el?.selectionStart ?? content.length;
    const end = el?.selectionEnd ?? content.length;
    const selected = content.slice(start, end) || placeholder;
    const next = content.slice(0, start) + before + selected + after + content.slice(end);
    setContent(next);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(start + before.length, start + before.length + selected.length);
    });
  };

  const insertRaw = (snippet: string) => {
    const el = textRef.current;
    const start = el?.selectionStart ?? content.length;
    const end = el?.selectionEnd ?? content.length;
    const next = content.slice(0, start) + snippet + content.slice(end);
    setContent(next);
    requestAnimationFrame(() => {
      el?.focus();
      const pos = start + snippet.length;
      el?.setSelectionRange(pos, pos);
    });
  };

  const onPickImage = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    setError("");
    try {
      const { url } = await uploadMedia(file);
      const alt = file.name.replace(/\.[^.]+$/, "").replace(/[\[\]()]/g, " ").trim() || "imagem";
      insertRaw(`\n![${alt}](${url})\n`);
    } catch (e) {
      setError(errText(e));
    } finally {
      setUploading(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (title.trim().length < 2) { setError("Dê um título com pelo menos 2 caracteres."); return; }
    if (content.trim().length < 20) { setError("Escreva pelo menos um parágrafo (20 caracteres) no texto do artigo."); return; }
    if (!license) { setError("Para publicar, confirme a licença CC BY-SA 4.0 abaixo."); return; }
    setError("");
    saveMut.mutate();
  };

  const toolbar: [string, string, () => void][] = [
    ["B", "Negrito", () => insert("**", "**")],
    ["I", "Itálico", () => insert("*", "*")],
    ["Título de seção", "Inserir título de seção", () => insert("\n## ", "\n", "Nova seção")],
    ["• Lista", "Inserir item de lista", () => insert("\n- ", "", "item")],
    ["[[Link interno]]", "Link para outro artigo", () => insert("[[", "]]", "Título do artigo")],
    ["❝ Citação", "Inserir citação", () => insert("\n> ", "", "citação")],
  ];

  return (
    <div className="pt-5">
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">
        {slug === null ? "Criar artigo" : `Editando “${initial.title}”`}
      </h1>
      <p className="mt-2 text-sm text-[var(--dim)]">
        Liberdade criativa total: qualquer assunto, seu estilo. Só não vale copiar texto protegido sem
        licença compatível, expor dados pessoais de terceiros ou difamar.{" "}
        <button type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: "regras" })}>
          Leia as regras
        </button>.
      </p>
      {savedDraft && (
        <div role="status" className="mt-3 flex flex-wrap items-center justify-between gap-2 border border-[var(--warn-border)] bg-[var(--warn-bg)] px-3 py-2 text-sm">
          <span>
            Há um rascunho salvo localmente ({new Date(savedDraft.savedAt).toLocaleString("pt-BR")}).
          </span>
          <span className="flex gap-2">
            <button type="button" className={btnGhost} onClick={restoreDraft}>Restaurar rascunho</button>
            <button type="button" className="text-xs text-[var(--danger)] underline" onClick={clearDraft}>Descartar</button>
          </span>
        </div>
      )}
      {draftSavedAt && (
        <p className="mt-2 text-xs text-[var(--dim)]">
          Rascunho salvo automaticamente neste navegador às {new Date(draftSavedAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}.
        </p>
      )}
      <ErrorNote message={error} />
      <form onSubmit={submit} className="mt-4 space-y-4">
        <div>
          <label htmlFor="titulo" className="font-medium">Título do artigo</label>
          <input id="titulo" {...FIELDS.createArticle.title} value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="Ex.: História do café no Brasil" className={`${inputCls} mt-1 font-serif text-lg`} />
        </div>
        <div>
          <label htmlFor="resumo" className="font-medium">Resumo (primeiro parágrafo)</label>
          <textarea id="resumo" {...FIELDS.createArticle.summary} value={summary}
            onChange={(e) => setSummary(e.target.value)} rows={2}
            placeholder="Uma ou duas frases que apresentam o assunto."
            className={`${inputCls} mt-1`} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="categoria" className="font-medium">Categoria</label>
            <input id="categoria" {...FIELDS.createArticle.category} value={category}
              onChange={(e) => setCategory(e.target.value)} list="categorias-sugeridas"
              className={`${inputCls} mt-1`} />
            <datalist id="categorias-sugeridas">
              {CATEGORY_SUGGESTIONS.map((c) => <option key={c} value={c} />)}
            </datalist>
          </div>
          <div>
            <label htmlFor="etiquetas" className="font-medium">Etiquetas (separadas por vírgula)</label>
            <input id="etiquetas" {...FIELDS.createArticle.tags} value={tags}
              onChange={(e) => setTags(e.target.value)}
              placeholder="ex.: café, exportação, história" className={`${inputCls} mt-1`} />
          </div>
        </div>
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="conteudo" className="font-medium">Texto do artigo</label>
            <div className="flex flex-wrap gap-1" role="toolbar" aria-label="Formatação">
              {toolbar.map(([label, aria, fn]) => (
                <button key={label} type="button" aria-label={aria} title={aria}
                  onClick={fn} className={`${btnGhost} px-2 py-1 text-xs`}>{label}</button>
              ))}
              {authMode === "cloudflare" && (
                <label className={`${btnGhost} cursor-pointer px-2 py-1 text-xs`}>
                  {uploading ? "Enviando imagem…" : "🖼 Enviar imagem"}
                  <input type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="sr-only"
                    aria-label="Enviar imagem para o artigo" disabled={uploading}
                    onChange={(e) => { void onPickImage(e.target.files?.[0]); e.target.value = ""; }} />
                </label>
              )}
              <button type="button" className={`${btnGhost} px-2 py-1 text-xs`}
                onClick={() => setPreview((p) => !p)}>
                {preview ? "Voltar a editar" : "Pré-visualizar"}
              </button>
            </div>
          </div>
          {preview ? (
            <div className="mt-1 border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-4">
              <p className="mb-3 text-xs uppercase tracking-wide text-[var(--dim)]">Pré-visualização</p>
              {summary && <p className="article-body mb-3 text-lg">{summary}</p>}
              <ArticleBody content={content || "_(nada escrito ainda)_"} nav={nav} existingSlugs={[]} />
            </div>
          ) : (
            <textarea id="conteudo" ref={textRef} {...FIELDS.createArticle.content} value={content}
              onChange={(e) => setContent(e.target.value)} rows={16}
              placeholder={"Escreva aqui. Use ## para títulos de seção, **negrito**, *itálico*, listas com - e [[links]] para outros artigos."}
              className={`${inputCls} mt-1 font-serif leading-relaxed`} />
          )}
          <p className="mt-1 text-xs text-[var(--dim)]">
            {content.length.toLocaleString("pt-BR")} caracteres · Formatação: ## seção · **negrito** ·
            *itálico* · - lista · &gt; citação · [[Artigo]] link interno · [texto](https://…) link externo · ![legenda](imagem) imagem enviada
          </p>
        </div>
        {slug !== null && (
          <div>
            <label htmlFor="resumo-edicao" className="font-medium">Resumo da edição</label>
            <input id="resumo-edicao" {...FIELDS.updateArticle.editSummary} value={editSummary}
              onChange={(e) => setEditSummary(e.target.value)}
              placeholder="Ex.: corrigi a data e adicionei uma seção"
              className={`${inputCls} mt-1`} />
          </div>
        )}
        <label className="flex items-start gap-2 border border-[var(--border-soft)] bg-[var(--box)] px-4 py-3 text-sm">
          <input type="checkbox" checked={license} onChange={(e) => setLicense(e.target.checked)}
            className="mt-1 h-4 w-4 shrink-0" />
          <span>
            Ao publicar, concordo em licenciar minha contribuição sob{" "}
            <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="wiki-link">
              Creative Commons Atribuição-CompartilhaIgual 4.0 (CC BY-SA 4.0)
            </a>
            : qualquer pessoa pode compartilhar e adaptar meu texto, inclusive comercialmente, desde que
            me dê crédito (pelo pseudônimo, no histórico) e distribua sob a mesma licença.
          </span>
        </label>
        <div className="flex flex-wrap gap-3 pb-2">
          <button type="submit" className={btnPrimary} disabled={saveMut.isPending}>
            {saveMut.isPending ? "Publicando…" : slug === null ? "Publicar artigo" : "Publicar alterações"}
          </button>
          <button type="button" className={btnGhost}
            onClick={() => nav(slug ? { kind: "article", slug, tab: "artigo" } : { kind: "home" })}>
            Cancelar
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------- Perfil e privacidade ----------

function ProfileView({ me, nav, canContribute }: { me: Me; nav: Navigate; canContribute: boolean }) {
  const queryClient = useQueryClient();
  const [displayName, setDisplayName] = useState(me?.displayName ?? "");
  const [bio, setBio] = useState(me?.bio ?? "");
  const [profilePublic, setProfilePublic] = useState(me?.profilePublic ?? true);
  const [showContributions, setShowContributions] = useState(me?.showContributions ?? true);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (me) {
      setDisplayName(me.displayName); setBio(me.bio);
      setProfilePublic(me.profilePublic); setShowContributions(me.showContributions);
    }
  }, [me?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveMut = useMutation({
    mutationFn: () => api.updateProfile({
      displayName: displayName.trim(), bio: bio.trim(), profilePublic, showContributions,
    }),
    onSuccess: () => { setSaved(true); setError(""); queryClient.invalidateQueries(); },
    onError: (e) => { setSaved(false); setError(errText(e)); },
  });

  if (!me) {
    return (
      <div className="pt-8">
        <h1 className="font-serif text-3xl font-normal">Perfil</h1>
        <p className="mt-3 text-[var(--dim)]">Você está navegando como visitante, em modo de leitura.</p>
      </div>
    );
  }

  return (
    <div className="pt-5">
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">Seu perfil</h1>
      <p className="mt-3 flex flex-wrap items-center gap-2">
        <span className="font-serif text-xl">{me.displayName}</span>
        <RoleBadge role={me.role} />
        {me.isOwner && <span className="text-sm text-[var(--dim)]">(dono(a) do espaço)</span>}
        {me.blocked && <span className="text-sm font-medium text-[var(--danger)]">conta bloqueada</span>}
      </p>
      <p className="mt-2 max-w-2xl text-sm text-[var(--dim)]">
        Você contribui sob <strong>pseudônimo</strong>: seu nome real nunca é guardado nem exibido na wiki.
        O histórico de revisões mostra só o pseudônimo — é ele que recebe o crédito CC BY-SA.
        {!me.registered && " Seu perfil é criado quando você salva aqui ou faz a primeira contribuição."}
      </p>
      <ErrorNote message={error} />
      {saved && <p role="status" className="my-3 border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">Perfil salvo.</p>}
      <form className="mt-4 max-w-2xl space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (displayName.trim().length < 2) { setError("Use um pseudônimo com pelo menos 2 caracteres."); return; }
          saveMut.mutate();
        }}>
        <div>
          <PseudonymField id="pseudonimo" value={displayName}
            onChange={setDisplayName} disabled={!canContribute} autoComplete="nickname" />
          <p className="mt-1 text-xs text-[var(--dim)]">
            Pode ser qualquer nome inventado — não precisa ser seu nome de verdade.
            Sem ideia? Gere um inspirado em autores brasileiros, no estilo AssisCurioso_4821.
          </p>
        </div>
        <div>
          <label htmlFor="bio" className="font-medium">Sobre você (opcional)</label>
          <textarea id="bio" {...FIELDS.updateProfile.bio} value={bio}
            onChange={(e) => setBio(e.target.value)} rows={3} disabled={!canContribute}
            placeholder="Interesses, assuntos que você gosta de escrever…"
            className={`${inputCls} mt-1`} />
        </div>
        <fieldset className="border border-[var(--border-soft)] bg-[var(--surface)] px-4 py-3">
          <legend className="px-1 font-medium">Privacidade</legend>
          <label className="flex items-start gap-2 py-1.5 text-sm">
            <input type="checkbox" checked={profilePublic} disabled={!canContribute}
              onChange={(e) => setProfilePublic(e.target.checked)} className="mt-0.5 h-4 w-4" />
            <span><strong>Perfil público</strong> — outras pessoas podem ver sua bio e data de entrada.
              Desligado, só pseudônimo e cargo aparecem.</span>
          </label>
          <label className="flex items-start gap-2 py-1.5 text-sm">
            <input type="checkbox" checked={showContributions} disabled={!canContribute}
              onChange={(e) => setShowContributions(e.target.checked)} className="mt-0.5 h-4 w-4" />
            <span><strong>Mostrar minhas contribuições</strong> — lista suas edições na página do perfil.
              O histórico de cada artigo continua mostrando o pseudônimo, como exige a atribuição CC BY-SA.</span>
          </label>
        </fieldset>
        {canContribute && (
          <button type="submit" className={btnPrimary} disabled={saveMut.isPending}>
            {saveMut.isPending ? "Salvando…" : "Salvar perfil"}
          </button>
        )}
      </form>
      <ChangePasswordBox />
      {canContribute && <RedeemCodeBox me={me} />}
      <div className="mt-6 flex flex-wrap gap-3 text-sm">
        {me.id && (
          <button type="button" className="wiki-link" onClick={() => nav({ kind: "user", userId: me.id })}>
            Ver como os outros veem meu perfil →
          </button>
        )}
        <button type="button" className="wiki-link" onClick={() => nav({ kind: "watchlist" })}>
          Meus artigos vigiados →
        </button>
        {ROLE_RANK[me.role] >= ROLE_RANK.administrador && (
          <button type="button" className="wiki-link" onClick={() => nav({ kind: "admin" })}>
            Painel de administração →
          </button>
        )}
      </div>
    </div>
  );
}

function UserView({ userId, nav }: { userId: string; nav: Navigate }) {
  const profileQ = useQuery({
    queryKey: ["user", userId],
    queryFn: () => api.getUserProfile({ userId }),
  });
  if (profileQ.isPending) return <p className="py-10 text-center text-[var(--dim)]">Carregando perfil…</p>;
  if (profileQ.error) return <ErrorNote message={errText(profileQ.error)} />;
  const p = profileQ.data;
  if (!p || !p.found) {
    return (
      <div className="pt-8">
        <h1 className="font-serif text-3xl font-normal">Colaborador não encontrado</h1>
        <p className="mt-3 text-[var(--dim)]">Este pseudônimo ainda não tem perfil na wiki.</p>
      </div>
    );
  }
  return (
    <div className="pt-5">
      <h1 className="flex flex-wrap items-center gap-3 border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">
        {p.displayName} <RoleBadge role={p.role} />
      </h1>
      {p.privateProfile ? (
        <p className="mt-4 text-[var(--dim)]">
          🔒 Este colaborador mantém o perfil privado. Só o pseudônimo e o cargo são públicos —
          o crédito das edições aparece no histórico de cada artigo.
        </p>
      ) : (
        <>
          {p.bio && <p className="mt-4 whitespace-pre-wrap">{p.bio}</p>}
          <p className="mt-2 text-sm text-[var(--dim)]">Na wiki desde {fmtDate(p.memberSince)}.</p>
          <h2 className="mt-6 border-b border-[var(--border-soft)] pb-2 font-serif text-2xl font-normal">
            Contribuições recentes
          </h2>
          {p.contributions.length === 0 ? (
            <p className="py-4 text-[var(--dim)]">Nenhuma contribuição pública para mostrar.</p>
          ) : (
            <ul className="divide-y divide-[var(--border-soft)]">
              {p.contributions.map((c) => (
                <li key={c.revisionId} className="py-2.5 text-sm">
                  <a href="#" className="wiki-link font-serif text-base"
                    onClick={(e) => { e.preventDefault(); nav({ kind: "article", slug: c.slug, tab: "artigo" }); }}>
                    {c.title}
                  </a>
                  <span className="text-[var(--dim)]"> · {c.editSummary} · {fmtDateTime(c.createdAt)}</span>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

// ---------- Códigos temporários de convite ----------

type InviteCode = ApiResponse<typeof api, "listInviteCodes">["codes"][number];

const INVITE_STATUS_LABEL: Record<InviteCode["status"], string> = {
  ativo: "Ativo", expirado: "Expirado", revogado: "Revogado", esgotado: "Esgotado",
};

function InviteCodesPanel({ isBureaucrat }: { isBureaucrat: boolean }) {
  const queryClient = useQueryClient();
  const [role, setRole] = useState<Role>("revisor");
  const [expiresInHours, setExpiresInHours] = useState(24);
  const [maxUses, setMaxUses] = useState(1);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ code: string; role: Role; maxUses: number; expiresAt: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const codesQ = useQuery({ queryKey: ["invite-codes"], queryFn: () => api.listInviteCodes({}) });
  const createMut = useMutation({
    mutationFn: () => api.createInviteCode({
      role, expiresInHours, maxUses, note: note.trim(),
    }),
    onSuccess: (data) => {
      setError(""); setCopied(false); setNote("");
      setCreated(data);
      queryClient.invalidateQueries();
    },
    onError: (e) => setError(errText(e)),
  });
  const revokeMut = useMutation({
    mutationFn: (id: number) => api.revokeInviteCode({ id }),
    onSuccess: () => { setError(""); queryClient.invalidateQueries(); },
    onError: (e) => setError(errText(e)),
  });

  const codes = codesQ.data?.codes ?? [];

  return (
    <section aria-label="Códigos temporários de convite">
      <h2 className="mt-8 border-b border-[var(--border-soft)] pb-2 font-serif text-2xl font-normal">
        Códigos temporários de convite
      </h2>
      <p className="mt-2 max-w-2xl text-sm text-[var(--dim)]">
        Gere um código para convidar alguém já com um cargo: quem se cadastrar com ele
        (ou resgatá-lo no perfil, se já tiver conta) recebe o cargo escolhido. O código
        tem validade e limite de usos, pode ser revogado a qualquer momento e só é
        mostrado por completo uma vez, na criação — depois, só o prefixo aparece aqui.
        {!isBureaucrat && " Como administrador, você gera códigos de editor e revisor; códigos de administrador e burocrata são gerados por burocratas."}
      </p>
      <ErrorNote message={error} />
      {created && (
        <div role="status" className="mt-3 max-w-2xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-emerald-950">
          <p className="text-sm font-medium">
            Código criado — copie agora, ele não será mostrado de novo:
          </p>
          <p className="mt-2 flex flex-wrap items-center gap-2">
            <code className="break-all border border-emerald-300 bg-white px-2 py-1 mono-code text-sm">
              {created.code}
            </code>
            <button type="button" className={btnGhost}
              onClick={() => {
                void navigator.clipboard?.writeText(created.code)
                  .then(() => setCopied(true))
                  .catch(() => setCopied(false));
              }}>
              {copied ? "Copiado ✓" : "Copiar código"}
            </button>
            <button type="button" className="text-sm wiki-link" onClick={() => setCreated(null)}>
              Fechar
            </button>
          </p>
          <p className="mt-2 text-xs">
            Concede {ROLE_LABEL[created.role].toLowerCase()}, até {created.maxUses}{" "}
            {created.maxUses === 1 ? "uso" : "usos"}, válido até {fmtDateTime(created.expiresAt)}.
            Guarde e compartilhe como uma senha.
          </p>
        </div>
      )}
      <form className="mt-4 flex max-w-2xl flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 100) {
            setError("O limite de usos precisa ser um número entre 1 e 100.");
            return;
          }
          createMut.mutate();
        }}>
        <div>
          <label htmlFor="convite-cargo" className="text-sm font-medium">Cargo concedido</label>
          <select id="convite-cargo" value={role}
            onChange={(e) => setRole(e.target.value as Role)}
            className="mt-1 block rounded-sm border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm">
            <option value="editor">Editor</option>
            <option value="revisor">Revisor</option>
            {isBureaucrat && <option value="administrador">Administrador</option>}
            {isBureaucrat && <option value="burocrata">Burocrata</option>}
          </select>
        </div>
        <div>
          <label htmlFor="convite-validade" className="text-sm font-medium">Validade</label>
          <select id="convite-validade" value={expiresInHours}
            onChange={(e) => setExpiresInHours(Number(e.target.value))}
            className="mt-1 block rounded-sm border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm">
            <option value={1}>1 hora</option>
            <option value={24}>24 horas</option>
            <option value={168}>7 dias</option>
            <option value={720}>30 dias</option>
          </select>
        </div>
        <div>
          <label htmlFor="convite-usos" className="text-sm font-medium">Usos máximos</label>
          <input id="convite-usos" {...FIELDS.createInviteCode.maxUses} value={maxUses}
            onChange={(e) => setMaxUses(Number(e.target.value))}
            className="mt-1 block w-24 rounded-sm border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm" />
        </div>
        <div className="min-w-44 flex-1">
          <label htmlFor="convite-nota" className="text-sm font-medium">Nota (opcional)</label>
          <input id="convite-nota" {...FIELDS.createInviteCode.note} value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Ex.: para a equipe de revisão"
            className="mt-1 block w-full rounded-sm border border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-sm" />
        </div>
        <button type="submit" className={btnPrimary} disabled={createMut.isPending}>
          {createMut.isPending ? "Gerando…" : "Gerar código"}
        </button>
      </form>

      {codesQ.isPending ? (
        <p className="py-4 text-sm text-[var(--dim)]">Carregando códigos…</p>
      ) : codesQ.error ? (
        <ErrorNote message={errText(codesQ.error)} />
      ) : codes.length === 0 ? (
        <p className="py-4 text-sm text-[var(--dim)]">Nenhum código gerado ainda.</p>
      ) : (
        <ul className="mt-2 divide-y divide-[var(--border-soft)]">
          {codes.map((c) => {
            const canRevoke = c.status === "ativo"
              && (isBureaucrat || ROLE_RANK[c.role] < ROLE_RANK.administrador);
            return (
              <li key={c.id} className="py-3 text-sm">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <code className="mono-code font-medium">{c.prefix}…</code>
                  <RoleBadge role={c.role} />
                  <span className={c.status === "ativo"
                    ? "font-medium text-emerald-700"
                    : "font-medium text-[var(--dim)]"}>
                    {INVITE_STATUS_LABEL[c.status]}
                  </span>
                  <span className="text-[var(--dim)]">
                    {c.usesCount}/{c.maxUses} {c.maxUses === 1 ? "uso" : "usos"}
                  </span>
                  {c.note && <span>“{c.note}”</span>}
                  {canRevoke && (
                    <button type="button" className={`${btnGhost} ml-auto`}
                      disabled={revokeMut.isPending}
                      aria-label={`Revogar código ${c.prefix}`}
                      onClick={() => revokeMut.mutate(c.id)}>
                      Revogar
                    </button>
                  )}
                </div>
                <p className="mt-1 text-xs text-[var(--dim)]">
                  Gerado por {c.createdByName} em {fmtDateTime(c.createdAt)} · válido até {fmtDateTime(c.expiresAt)}
                  {c.revokedAt && ` · revogado por ${c.revokedByName ?? "administração"} em ${fmtDateTime(c.revokedAt)}`}
                </p>
                {c.uses.length > 0 && (
                  <p className="mt-1 text-xs text-[var(--dim)]">
                    Usado por: {c.uses.map((u) => `${u.userName} (${fmtDateTime(u.usedAt)})`).join(", ")}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function RedeemCodeBox({ me }: { me: NonNullable<Me> }) {
  const queryClient = useQueryClient();
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [granted, setGranted] = useState<Role | null>(null);
  const mut = useMutation({
    mutationFn: () => api.redeemInviteCode({ code: code.trim() }),
    onSuccess: (data) => {
      setError(""); setGranted(data.role); setCode("");
      queryClient.invalidateQueries();
    },
    onError: (e) => { setGranted(null); setError(errText(e)); },
  });
  if (me.role === "burocrata" || me.blocked) return null;
  return (
    <form className="mt-8 max-w-2xl space-y-3 border border-[var(--border-soft)] bg-[var(--surface)] px-4 py-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!code.trim()) { setError("Cole o código de convite que você recebeu."); return; }
        mut.mutate();
      }}>
      <h2 className="font-serif text-xl font-normal">Código de convite</h2>
      <p className="text-sm text-[var(--dim)]">
        Recebeu um código de convite da administração? Resgate aqui para receber o cargo
        que ele concede. Seu cargo atual é {ROLE_LABEL[me.role].toLowerCase()}.
      </p>
      <ErrorNote message={error} />
      {granted && (
        <p role="status" className="border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
          Código resgatado: agora você é {ROLE_LABEL[granted].toLowerCase()}. 🎉
        </p>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-56 flex-1">
          <label htmlFor="resgatar-codigo" className="text-sm font-medium">Código de convite</label>
          <input id="resgatar-codigo" {...FIELDS.redeemInviteCode.code} value={code}
            onChange={(e) => setCode(e.target.value)}
            autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            placeholder="convite-…"
            className={`${inputCls} mt-1 mono-code text-sm`} />
        </div>
        <button type="submit" className={btnPrimary} disabled={mut.isPending}>
          {mut.isPending ? "Resgatando…" : "Resgatar código"}
        </button>
      </div>
    </form>
  );
}

// ---------- Administração ----------

function AdminView({ nav }: { nav: Navigate }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState("");
  const adminQ = useQuery({ queryKey: ["admin"], queryFn: () => api.adminOverview({}) });

  const roleMut = useMutation({
    mutationFn: (args: { userId: string; role: Role }) => api.setUserRole(args),
    onSuccess: () => { setError(""); queryClient.invalidateQueries(); },
    onError: (e) => setError(errText(e)),
  });
  const blockMut = useMutation({
    mutationFn: (args: { userId: string; blocked: boolean }) => api.setUserBlocked(args),
    onSuccess: () => { setError(""); queryClient.invalidateQueries(); },
    onError: (e) => setError(errText(e)),
  });
  const restoreMut = useMutation({
    mutationFn: (slug: string) => api.setArticleStatus({ slug, status: "published" }),
    onSuccess: () => { setError(""); queryClient.invalidateQueries(); },
    onError: (e) => setError(errText(e)),
  });

  if (adminQ.isPending) return <p className="py-10 text-center text-[var(--dim)]">Carregando administração…</p>;
  if (adminQ.error) {
    return (
      <div className="pt-8">
        <h1 className="font-serif text-3xl font-normal">Administração</h1>
        <ErrorNote message={errText(adminQ.error)} />
        <p className="text-[var(--dim)]">
          Esta área é para administradores e burocratas.{" "}
          <button type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: "cargos" })}>
            Entenda os cargos
          </button>.
        </p>
      </div>
    );
  }
  const data = adminQ.data;
  if (!data) return null;
  const isBureaucrat = data.myRole === "burocrata";

  return (
    <div className="pt-5">
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">Administração</h1>
      <p className="mt-2 text-sm text-[var(--dim)]">
        Seu cargo: <strong>{ROLE_LABEL[data.myRole]}</strong>.{" "}
        {isBureaucrat
          ? "Como burocrata, você pode conceder qualquer cargo, inclusive administrador."
          : "Como administrador, você concede editor e revisor; cargos de administrador são concedidos por burocratas."}
      </p>
      <ErrorNote message={error} />

      <h2 className="mt-6 border-b border-[var(--border-soft)] pb-2 font-serif text-2xl font-normal">
        Colaboradores ({data.users.length})
      </h2>
      {data.users.length === 0 && (
        <p className="py-4 text-[var(--dim)]">Nenhum colaborador registrado ainda.</p>
      )}
      <ul className="divide-y divide-[var(--border-soft)]">
        {data.users.map((u) => (
          <li key={u.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3">
            <button type="button" className="wiki-link font-medium"
              onClick={() => nav({ kind: "user", userId: u.id })}>{u.displayName}</button>
            <RoleBadge role={u.role} />
            {u.blocked && <span className="text-sm font-medium text-[var(--danger)]">bloqueado</span>}
            <span className="text-sm text-[var(--dim)]">
              {u.edits} {u.edits === 1 ? "edição" : "edições"} · desde {fmtDate(u.memberSince)}
            </span>
            <span className="ml-auto flex flex-wrap items-center gap-2">
              <label className="sr-only" htmlFor={`cargo-${u.id}`}>Cargo de {u.displayName}</label>
              <select id={`cargo-${u.id}`} value={u.role}
                disabled={roleMut.isPending || (!isBureaucrat && ROLE_RANK[u.role] >= ROLE_RANK.administrador)}
                onChange={(e) => roleMut.mutate({ userId: u.id, role: e.target.value as Role })}
                className="rounded-sm border border-[var(--border)] bg-[var(--surface)] px-2 py-1.5 text-sm disabled:opacity-50">
                <option value="editor">Editor</option>
                <option value="revisor">Revisor</option>
                {isBureaucrat && <option value="administrador">Administrador</option>}
                {isBureaucrat && <option value="burocrata">Burocrata</option>}
                {!isBureaucrat && u.role === "administrador" && <option value="administrador">Administrador</option>}
                {!isBureaucrat && u.role === "burocrata" && <option value="burocrata">Burocrata</option>}
              </select>
              {u.role !== "burocrata" && (isBureaucrat || ROLE_RANK[u.role] < ROLE_RANK.administrador) && (
                <button type="button" className={btnGhost} disabled={blockMut.isPending}
                  onClick={() => blockMut.mutate({ userId: u.id, blocked: !u.blocked })}>
                  {u.blocked ? "Desbloquear" : "Bloquear"}
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>

      <InviteCodesPanel isBureaucrat={isBureaucrat} />

      <h2 className="mt-8 border-b border-[var(--border-soft)] pb-2 font-serif text-2xl font-normal">
        Artigos excluídos ({data.deleted.length})
      </h2>
      {data.deleted.length === 0 ? (
        <p className="py-4 text-[var(--dim)]">Nenhum artigo excluído.</p>
      ) : (
        <ul className="divide-y divide-[var(--border-soft)]">
          {data.deleted.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-3 py-3">
              <span className="font-serif text-lg">{c.title}</span>
              <span className="text-sm text-[var(--dim)]">{c.category} · excluído (editado em {fmtDate(c.updatedAt)})</span>
              <button type="button" className={`${btnGhost} ml-auto`} disabled={restoreMut.isPending}
                onClick={() => restoreMut.mutate(c.slug)}>
                Restaurar
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-4 text-sm text-[var(--dim)]">
        Para proteger ou excluir um artigo, abra o artigo e use as ferramentas de moderação no fim da página.
      </p>
    </div>
  );
}

// ---------- Páginas de ajuda / políticas ----------

function HelpView({ page, nav }: { page: HelpPage; nav: Navigate }) {
  const titles: Record<HelpPage, string> = {
    sobre: "Sobre a Brasilpédia",
    regras: "Liberdade criativa e regras da comunidade",
    privacidade: "Política de privacidade",
    licenca: "Licença CC BY-SA 4.0",
    cargos: "Cargos de administração",
  };
  return (
    <div className="pt-5">
      <h1 className="border-b border-[var(--border)] pb-2 font-serif text-3xl font-normal">{titles[page]}</h1>
      <div className="article-body mt-4 max-w-3xl">
        {page === "sobre" && (
          <>
            <p>
              A <strong>Brasilpédia</strong> é uma enciclopédia colaborativa inspirada na Wikipédia, mas sem
              tema obrigatório: aqui cabe <strong>qualquer assunto</strong> — história, ciência, esporte,
              cultura pop, o seu bairro, um hobby, uma receita de família, uma biografia.
            </p>
            <h2>Como funciona</h2>
            <ul>
              <li>Qualquer colaborador com acesso de edição pode <strong>criar e editar artigos</strong>.</li>
              <li>Cada edição vira uma <strong>revisão</strong> no histórico — nada se perde, e o crédito de cada autor fica registrado.</li>
              <li>Cada artigo tem uma página de <strong>discussão</strong> para sugestões e debates.</li>
              <li>Você contribui sob <strong>pseudônimo</strong>, protegendo sua privacidade.</li>
              <li>Todo o conteúdo é livre, sob <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="wiki-link">CC BY-SA 4.0</a>.</li>
            </ul>
            <h2>Por onde começar</h2>
            <p>
              Busque um assunto na página principal. Se o artigo não existir, o link aparece{" "}
              <span className="wiki-redlink">em vermelho</span> — clique nele para criar. Dentro dos artigos,
              use <code>[[Título]]</code> para ligar um artigo ao outro.
            </p>
          </>
        )}
        {page === "regras" && (
          <>
            <p>
              A regra de ouro é a <strong>liberdade criativa</strong>: escreva sobre o que quiser, no seu
              estilo, com humor, opinião fundamentada, ficção declarada, ensaio, lista, crônica. Não há
              pauta obrigatória nem exigência de neutralidade enciclopédica — mas bom senso continua valendo.
            </p>
            <h2>O que não vale</h2>
            <ul>
              <li><strong>Expor dados pessoais de terceiros</strong> (endereço, telefone, documentos, fotos íntimas) — privacidade é para todo mundo.</li>
              <li><strong>Difamar</strong> pessoas reais com acusações falsas.</li>
              <li><strong>Copiar texto protegido</strong> por direitos autorais sem licença compatível com CC BY-SA. Cite e resuma com suas palavras, indicando a fonte.</li>
              <li><strong>Vandalismo</strong>: apagar ou deturpar artigos alheios por maldade. Discordou? Edite, argumente na discussão, ou crie sua versão.</li>
              <li>Conteúdo ilegal ou que incite violência.</li>
            </ul>
            <h2>Boas práticas</h2>
            <ul>
              <li>Indique fontes com links externos quando afirmar fatos.</li>
              <li>Use o resumo da edição para explicar o que mudou.</li>
              <li>Seja gentil na discussão — liberdade criativa inclui respeitar quem escreve.</li>
            </ul>
            <p>
              Quem quebra as regras pode ter edições revertidas, artigos protegidos contra edição e, em
              casos graves, a conta bloqueada pela administração. Sempre cabe recorrer na discussão.
            </p>
          </>
        )}
        {page === "privacidade" && (
          <>
            <p>
              A Brasilpédia foi pensada para você contribuir <strong>sem se expor</strong>.
            </p>
            <h2>O que é guardado</h2>
            <ul>
              <li>Seu <strong>pseudônimo</strong> escolhido, bio opcional e preferências de privacidade.</li>
              <li>Suas <strong>contribuições</strong>: artigos, revisões e comentários, sempre assinados pelo pseudônimo.</li>
              <li>Um identificador interno opaco que liga suas contribuições à sua conta — ele não contém seu nome.</li>
            </ul>
            <h2>O que nunca aparece</h2>
            <ul>
              <li>Seu <strong>nome real</strong> não é guardado no perfil nem exibido em nenhuma página.</li>
              <li>Seu <strong>e-mail</strong> (usado apenas para entrar e recuperar a senha no site público) nunca é exibido em nenhuma página. Nenhum telefone ou documento é pedido.</li>
            </ul>
            <h2>Seus controles</h2>
            <ul>
              <li><strong>Perfil privado</strong>: esconde bio e data de entrada; só pseudônimo e cargo ficam visíveis.</li>
              <li><strong>Ocultar contribuições</strong>: remove a lista de edições da página do perfil.</li>
              <li>Troque de pseudônimo quando quiser, na página do seu perfil.</li>
            </ul>
            <p>
              Uma observação honesta: o histórico de cada artigo mostra o pseudônimo de quem editou, porque
              a licença CC BY-SA exige atribuição aos autores. Se você trocar de pseudônimo, as revisões
              antigas mantêm o nome usado na época — escolha um pseudônimo que não te identifique se isso
              for importante para você.
            </p>
            <p>
              <button type="button" className="wiki-link" onClick={() => nav({ kind: "profile" })}>
                Ajustar minha privacidade →
              </button>
            </p>
          </>
        )}
        {page === "licenca" && (
          <>
            <p>
              Todo o conteúdo da Brasilpédia — artigos e comentários — é publicado sob a licença{" "}
              <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="wiki-link">
                Creative Commons Atribuição-CompartilhaIgual 4.0 Internacional (CC BY-SA 4.0)
              </a>
              , a mesma família de licença usada pela Wikipédia.
            </p>
            <h2>Você tem o direito de</h2>
            <ul>
              <li><strong>Compartilhar</strong> — copiar e redistribuir o material em qualquer suporte ou formato, para qualquer fim, mesmo comercial.</li>
              <li><strong>Adaptar</strong> — remixar, transformar e criar a partir do material, para qualquer fim, mesmo comercial.</li>
              <li>O licenciante não pode revogar esses direitos enquanto você respeitar os termos.</li>
            </ul>
            <h2>De acordo com os termos</h2>
            <ul>
              <li><strong>Atribuição</strong> — dê o devido crédito (o histórico de revisões lista os autores pelo pseudônimo), forneça um link para a licença e indique se fez alterações, sem sugerir que os autores apoiam seu uso.</li>
              <li><strong>CompartilhaIgual</strong> — se remixar, transformar ou criar a partir do material, distribua suas contribuições sob a mesma licença.</li>
              <li><strong>Sem restrições adicionais</strong> — nada de termos jurídicos ou medidas tecnológicas que restrinjam o que a licença permite.</li>
            </ul>
            <p>
              Outros direitos — como imagem, privacidade e direitos morais — podem limitar certos usos.
              Este resumo não substitui o texto completo da licença:{" "}
              <a href={LICENSE_URL} target="_blank" rel="noreferrer" className="wiki-link">
                leia os termos em creativecommons.org
              </a>.
            </p>
            <h2>Ao contribuir</h2>
            <p>
              Ao publicar um artigo ou comentário, você confirma no editor que licencia sua contribuição
              sob CC BY-SA 4.0. Isso é permanente para aquela versão do texto — é o que garante que a wiki
              continue livre para todo mundo.
            </p>
          </>
        )}
        {page === "cargos" && (
          <>
            <p>
              Como na Wikipédia, a Brasilpédia tem cargos para cuidar da casa sem fechar a porta para quem
              escreve. Todo colaborador começa como <strong>editor</strong>.
            </p>
            <h2>Os cargos</h2>
            <ul>
              <li><strong>Editor</strong> — cria e edita artigos abertos, comenta nas discussões, vigia artigos.</li>
              <li><strong>Revisor</strong> — tudo do editor, mais: reverter artigos para revisões antigas, remover comentários abusivos, semiproteger artigos e editar artigos semiprotegidos.</li>
              <li><strong>Administrador</strong> — tudo do revisor, mais: excluir e restaurar artigos, proteger artigos totalmente, bloquear colaboradores e conceder os cargos de editor e revisor.</li>
              <li><strong>Burocrata</strong> — tudo do administrador, mais: conceder qualquer cargo, inclusive administrador e burocrata. Quem criou o espaço é burocrata.</li>
            </ul>
            <h2>Códigos de convite</h2>
            <p>
              Administradores e burocratas podem gerar <strong>códigos temporários de convite</strong> no
              painel de administração: cada código tem validade (de 1 hora a 30 dias), limite de usos e
              concede um cargo a quem se cadastra com ele ou o resgata no perfil. Códigos que concedem
              administrador ou burocrata só são gerados por burocratas, e qualquer código pode ser
              revogado a qualquer momento. Se você recebeu um código, guarde-o como uma senha.
            </p>
            <h2>Proteção de artigos</h2>
            <ul>
              <li><strong>Aberta</strong> — qualquer editor pode editar (o padrão).</li>
              <li><strong>Semiprotegida</strong> — só revisores ou superiores editam; os demais sugerem na discussão.</li>
              <li><strong>Protegida</strong> — só administradores editam.</li>
            </ul>
            <p>
              Cargos são confiança, não prêmio: servem para proteger a liberdade criativa de todo mundo,
              não para censurar assuntos. Decisões podem ser questionadas nas páginas de discussão.
            </p>
          </>
        )}
      </div>
      <nav className="mt-8 flex flex-wrap gap-x-4 gap-y-2 border-t border-[var(--border-soft)] pt-4 text-sm" aria-label="Páginas de ajuda">
        {(["sobre", "regras", "privacidade", "licenca", "cargos"] as HelpPage[])
          .filter((p) => p !== page)
          .map((p) => (
            <button key={p} type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: p })}>
              {titles[p]}
            </button>
          ))}
      </nav>
    </div>
  );
}

// ---------- Login (versão Cloudflare) ----------

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: {
        sitekey: string; callback: (token: string) => void;
        "expired-callback"?: () => void; "error-callback"?: () => void;
        "timeout-callback"?: () => void;
      }) => string;
      reset: (id?: string) => void;
      remove?: (id?: string) => void;
    };
  }
}

function TurnstileBox({ siteKey, onToken }: { siteKey: string; onToken: (t: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!siteKey || !ref.current) return;
    ref.current.innerHTML = "";
    let widgetId = "";
    let cancelled = false;
    const render = () => {
      if (cancelled || !ref.current || !window.turnstile || widgetId) return;
      try {
        widgetId = window.turnstile.render(ref.current, {
          sitekey: siteKey,
          callback: (token) => { setFailed(false); onToken(token); },
          // O token vale uma vez e expira em ~5 min: ao expirar, limpa para
          // o formulário pedir uma verificação nova em vez de reusar o velho.
          "expired-callback": () => onToken(""),
          "timeout-callback": () => onToken(""),
          "error-callback": () => { onToken(""); setFailed(true); },
        });
      } catch {
        onToken("");
        setFailed(true);
      }
    };
    let scriptEl: HTMLScriptElement | null = null;
    const onError = () => { if (!cancelled) setFailed(true); };
    if (window.turnstile) {
      render();
    } else {
      // Reaproveita a tag se outra tela já a inseriu (evita carregar 2x).
      let script = document.querySelector<HTMLScriptElement>(
        'script[src^="https://challenges.cloudflare.com/turnstile/v0/api.js"]',
      );
      if (script && attempt > 0) {
        script.remove();
        script = null;
      }
      if (!script) {
        script = document.createElement("script");
        script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
        script.async = true;
        document.head.appendChild(script);
      }
      scriptEl = script;
      script.addEventListener("load", render);
      script.addEventListener("error", onError);
      // Se o script já tinha carregado entre a checagem e o listener:
      if (window.turnstile) render();
    }
    return () => {
      cancelled = true;
      if (scriptEl) {
        scriptEl.removeEventListener("load", render);
        scriptEl.removeEventListener("error", onError);
      }
      if (widgetId) window.turnstile?.remove?.(widgetId);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteKey, attempt]);
  if (!siteKey) return null;
  return (
    <div>
      <div ref={ref} className="min-h-[65px]" aria-label="Verificação anti-robô" />
      {failed && (
        <p className="mt-1 text-sm text-[var(--danger)]" role="alert">
          A verificação anti-robô encontrou um erro.{" "}
          <button
            type="button"
            className="wiki-link"
            onClick={() => { setFailed(false); onToken(""); setAttempt((a) => a + 1); }}
          >
            Tentar a verificação de novo
          </button>
        </p>
      )}
    </div>
  );
}

function AuthView({ mode, resetToken, nav }: {
  mode: "login" | "register" | "forgot" | "reset"; resetToken?: string; nav: Navigate;
}) {
  const queryClient = useQueryClient();
  const { turnstileSiteKey } = useContext(AuthModeContext);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [bootstrapToken, setBootstrapToken] = useState("");
  const [showBootstrap, setShowBootstrap] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState("");
  // O token do Turnstile é de uso único: depois de um envio que falhou,
  // remontar a caixa gera uma verificação nova (senão o servidor recusa
  // o token já usado e a pessoa fica presa no erro anti-robô).
  const [turnstileRound, setTurnstileRound] = useState(0);
  const [error, setError] = useState("");
  const [successMsg, setSuccessMsg] = useState("");
  const isRegister = mode === "register";
  const isForgot = mode === "forgot";
  const isReset = mode === "reset";

  const mut = useMutation({
    mutationFn: async () => {
      if (isForgot) {
        return await authApi.forgotPassword({
          email: email.trim(),
          turnstileToken: turnstileToken || undefined,
        });
      }
      if (isReset) {
        return await authApi.resetPassword({
          token: resetToken ?? "",
          newPassword: password,
          passwordConfirm,
        });
      }
      return isRegister
        ? await authApi.register({
            email: email.trim(), password, passwordConfirm, displayName: displayName.trim(),
            bootstrapToken: bootstrapToken.trim() || undefined,
            turnstileToken: turnstileToken || undefined,
          })
        : await authApi.login({ email: email.trim(), password, turnstileToken: turnstileToken || undefined });
    },
    onSuccess: (res) => {
      setError("");
      if (isForgot) {
        setSuccessMsg("message" in res && res.message
          ? res.message
          : "Se existir uma conta com esse e-mail, enviamos um link para redefinir a senha.");
        setTurnstileToken("");
        setTurnstileRound((r) => r + 1);
        return;
      }
      if (isReset) {
        setSuccessMsg("Senha redefinida com sucesso! Outras sessões foram encerradas. Já pode entrar com a nova senha.");
        setPassword("");
        setPasswordConfirm("");
        return;
      }
      queryClient.invalidateQueries();
      nav({ kind: "home" });
    },
    onError: (e) => {
      setSuccessMsg("");
      setError(errText(e));
      setTurnstileToken("");
      setTurnstileRound((r) => r + 1);
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setSuccessMsg("");
    // Todas as validações locais acontecem ANTES do envio: assim um erro de
    // digitação (ex.: senhas diferentes) não consome o token anti-robô,
    // que é de uso único.
    if (isForgot) {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setError("Informe um e-mail válido."); return; }
      if (turnstileSiteKey && !turnstileToken) { setError("Complete a verificação anti-robô abaixo."); return; }
      setError("");
      mut.mutate();
      return;
    }
    if (isReset) {
      if (!resetToken) { setError("Este link de redefinição é inválido ou expirou. Peça um novo link."); return; }
      if (password.length < 10) { setError("A nova senha precisa de pelo menos 10 caracteres."); return; }
      if (password !== passwordConfirm) {
        setError("As senhas não coincidem. Confira os dois campos e tente de novo.");
        return;
      }
      setError("");
      mut.mutate();
      return;
    }
    if (isRegister && displayName.trim().length < 2) { setError("Escolha um pseudônimo com pelo menos 2 caracteres — ou gere um no botão “Gerar pseudônimo”."); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) { setError("Informe um e-mail válido."); return; }
    if (password.length < 10) { setError("A senha precisa de pelo menos 10 caracteres."); return; }
    if (isRegister && password !== passwordConfirm) {
      setError("As senhas não coincidem. Confira os dois campos e tente de novo — a verificação anti-robô não foi usada.");
      return;
    }
    if (turnstileSiteKey && !turnstileToken) { setError("Complete a verificação anti-robô abaixo."); return; }
    setError("");
    mut.mutate();
  };

  const heading = isRegister
    ? "Criar conta"
    : isForgot
      ? "Recuperar senha"
      : isReset
        ? "Redefinir senha"
        : "Entrar na Brasilpédia";
  const subtitle = isRegister
    ? "Conta gratuita. Seu e-mail serve só para entrar — nunca é exibido. Você contribui sob pseudônimo."
    : isForgot
      ? "Informe o e-mail da sua conta. Enviaremos um link de uso único válido por 1 hora."
      : isReset
        ? "Escolha uma nova senha para sua conta. As sessões antigas serão encerradas."
        : "Bem-vindo(a) de volta. Ler é livre sem conta; entrar é para contribuir.";

  return (
    <div className="mx-auto max-w-md pt-8">
      <h1 className="border-b border-[var(--border)] pb-2 text-center font-serif text-3xl font-normal">
        {heading}
      </h1>
      <p className="mt-3 text-center text-sm text-[var(--dim)]">
        {subtitle}
      </p>
      <ErrorNote message={error} />
      {successMsg && (
        <p role="status" className="my-3 border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
          {successMsg}
        </p>
      )}
      {isReset && successMsg ? (
        <div className="mt-5 border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-5 text-center">
          <button type="button" className={`${btnPrimary} w-full py-2.5`}
            onClick={() => nav({ kind: "auth", mode: "login" })}>
            Ir para Entrar
          </button>
        </div>
      ) : (
        <form onSubmit={submit} className="mt-5 space-y-4 border border-[var(--border-soft)] bg-[var(--surface)] px-5 py-5">
          {isRegister && (
            <PseudonymField id="auth-pseudonimo" value={displayName}
              onChange={setDisplayName} autoComplete="nickname" />
          )}
          {!isReset && (
            <div>
              <label htmlFor="auth-email" className="font-medium">E-mail</label>
              <input id="auth-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)}
                autoComplete="email" maxLength={254} className={`${inputCls} mt-1`} />
            </div>
          )}
          {!isForgot && (
            <PasswordField id="auth-senha" label={isReset ? "Nova senha" : "Senha"} value={password} onChange={setPassword}
              autoComplete={isRegister || isReset ? "new-password" : "current-password"}
              showStrength={isRegister || isReset} />
          )}
          {mode === "login" && (
            <div className="-mt-2 text-right">
              <button type="button" className="text-xs wiki-link"
                onClick={() => nav({ kind: "auth", mode: "forgot" })}>
                Esqueci minha senha
              </button>
            </div>
          )}
          {(isRegister || isReset) && (
            <div>
              <PasswordField id="auth-senha-confirmar" label={isReset ? "Confirmar nova senha" : "Confirmar senha"}
                value={passwordConfirm} onChange={setPasswordConfirm}
                autoComplete="new-password" />
              <p aria-live="polite" className="mt-1 text-xs">
                {passwordConfirm.length > 0 && (password === passwordConfirm
                  ? <span className="font-medium text-emerald-700">✓ As senhas coincidem.</span>
                  : <span className="text-[var(--danger)]">As senhas ainda não coincidem.</span>)}
              </p>
            </div>
          )}
          {isRegister && !showBootstrap && (
            <button type="button" className="text-xs wiki-link" onClick={() => setShowBootstrap(true)}>
              Tenho um código de fundação ou de convite
            </button>
          )}
          {isRegister && showBootstrap && (
            <div>
              <label htmlFor="auth-fundacao" className="font-medium">Código de fundação ou de convite</label>
              <input id="auth-fundacao" value={bootstrapToken} onChange={(e) => setBootstrapToken(e.target.value)}
                autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
                maxLength={200} className={`${inputCls} mono-code mt-1`} />
              <p className="mt-1 text-xs text-[var(--dim)]">
                O código de fundação cria a primeira conta de burocrata, de quem hospeda a wiki.
                Um código de convite temporário, gerado pela administração, já entra com o cargo
                que ele concede. Se você não recebeu um código, deixe vazio — a conta comum é de editor.
                No código de fundação, maiúsculas, hífens e espaços não importam; use sempre o
                código mais recente, pois os antigos são revogados.
              </p>
            </div>
          )}
          {!isReset && (
            <TurnstileBox key={turnstileRound} siteKey={turnstileSiteKey} onToken={setTurnstileToken} />
          )}
          <button type="submit" className={`${btnPrimary} w-full py-2.5`} disabled={mut.isPending}>
            {mut.isPending
              ? "Aguarde…"
              : isRegister
                ? "Criar minha conta"
                : isForgot
                  ? "Enviar link de redefinição"
                  : isReset
                    ? "Redefinir senha"
                    : "Entrar"}
          </button>
        </form>
      )}
      <p className="mt-4 text-center text-sm">
        {isRegister ? (
          <>Já tem conta?{" "}
            <button type="button" className="wiki-link" onClick={() => nav({ kind: "auth", mode: "login" })}>Entrar</button>
          </>
        ) : isForgot || isReset ? (
          <>
            <button type="button" className="wiki-link" onClick={() => nav({ kind: "auth", mode: "login" })}>Voltar para Entrar</button>
            {isReset && (
              <>
                {" · "}
                <button type="button" className="wiki-link" onClick={() => nav({ kind: "auth", mode: "forgot" })}>Pedir novo link</button>
              </>
            )}
          </>
        ) : (
          <>Ainda não tem conta?{" "}
            <button type="button" className="wiki-link" onClick={() => nav({ kind: "auth", mode: "register" })}>Criar conta gratuita</button>
          </>
        )}
      </p>
      <p className="mt-3 text-center text-xs text-[var(--dim)]">
        Ao contribuir, você licencia seu texto sob CC BY-SA 4.0 e assina com o pseudônimo.{" "}
        <button type="button" className="wiki-link" onClick={() => nav({ kind: "help", page: "privacidade" })}>
          Como tratamos sua privacidade
        </button>
      </p>
    </div>
  );
}

function ChangePasswordBox() {
  const { authMode } = useContext(AuthModeContext);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [nextConfirm, setNextConfirm] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const mut = useMutation({
    mutationFn: () => authApi.changePassword({
      currentPassword: current, newPassword: next, passwordConfirm: nextConfirm,
    }),
    onSuccess: () => { setDone(true); setError(""); setCurrent(""); setNext(""); setNextConfirm(""); },
    onError: (e) => { setDone(false); setError(errText(e)); },
  });
  if (authMode !== "cloudflare") return null;
  return (
    <form className="mt-8 max-w-2xl space-y-3 border border-[var(--border-soft)] bg-[var(--surface)] px-4 py-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (next.length < 10) { setError("A nova senha precisa de pelo menos 10 caracteres."); return; }
        if (next !== nextConfirm) { setError("As senhas novas não coincidem. Confira os dois campos."); return; }
        mut.mutate();
      }}>
      <h2 className="font-serif text-xl font-normal">Trocar senha</h2>
      <ErrorNote message={error} />
      {done && <p role="status" className="border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">Senha trocada. Outras sessões foram encerradas.</p>}
      <PasswordField id="senha-atual" label="Senha atual" value={current} onChange={setCurrent}
        autoComplete="current-password" />
      <PasswordField id="senha-nova" label="Nova senha" value={next} onChange={setNext}
        autoComplete="new-password" showStrength />
      <div>
        <PasswordField id="senha-nova-confirmar" label="Confirmar nova senha"
          value={nextConfirm} onChange={setNextConfirm} autoComplete="new-password" />
        <p aria-live="polite" className="mt-1 text-xs">
          {nextConfirm.length > 0 && (next === nextConfirm
            ? <span className="font-medium text-emerald-700">✓ As senhas coincidem.</span>
            : <span className="text-[var(--danger)]">As senhas ainda não coincidem.</span>)}
        </p>
      </div>
      <button type="submit" className={btnPrimary} disabled={mut.isPending}>
        {mut.isPending ? "Trocando…" : "Trocar senha"}
      </button>
    </form>
  );
}
