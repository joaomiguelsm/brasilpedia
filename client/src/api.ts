// Typed RPC client. Types come straight from `server/src/actions.ts` — no
// codegen. `createActionClient` returns a proxy that POSTs `{action, args}`
// to `./actions` and returns the typed response.
//
// `import type { Actions }` is type-only by design: the client bundle never
// pulls in any server runtime (bun:sqlite, file APIs, etc.). With
// `verbatimModuleSyntax: true`, dropping `type` is a compile error.

import type { Actions } from "../../server/src/actions";
import { createActionClient } from "@hatch/space-sdk/client";

export const api = createActionClient<typeof Actions>();

// Re-exported for convenience so client code can do
//
//     import { api, type ApiResponse } from "./api";
//     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
//
// They are also available directly from "@hatch/space-sdk/client".
export type { ApiRequest, ApiResponse } from "@hatch/space-sdk/client";

// Login próprio e upload de imagens existem só na versão Cloudflare
// (cloudflare/client/api.ts implementa esta mesma interface contra o Worker).
// Neste espaço a identidade vem da plataforma, então estas chamadas nunca
// são oferecidas na interface (ver `authMode` em getHome).
export interface AuthApi {
  register(args: {
    email: string; password: string; passwordConfirm: string; displayName: string;
    bootstrapToken?: string; turnstileToken?: string;
  }): Promise<{ ok: true }>;
  login(args: { email: string; password: string; turnstileToken?: string }): Promise<{ ok: true }>;
  logout(): Promise<{ ok: true }>;
  changePassword(args: {
    currentPassword: string; newPassword: string; passwordConfirm?: string;
  }): Promise<{ ok: true }>;
  forgotPassword(args: { email: string; turnstileToken?: string }): Promise<{ ok: true; message: string }>;
  resetPassword(args: { token: string; newPassword: string; passwordConfirm: string }): Promise<{ ok: true }>;
}

const cloudflareOnly = async (): Promise<never> => {
  throw new Error("Disponível apenas na versão Cloudflare da Brasilpédia.");
};

export const authApi: AuthApi = {
  register: cloudflareOnly,
  login: cloudflareOnly,
  logout: cloudflareOnly,
  changePassword: cloudflareOnly,
  forgotPassword: cloudflareOnly,
  resetPassword: cloudflareOnly,
};

export const uploadMedia: (file: File) => Promise<{ url: string }> = cloudflareOnly;
