// Cliente da versão Cloudflare: mesma interface de client/src/api.ts,
// falando com o Worker (POST /actions, /api/auth/*, /api/media).
// O cookie de sessão é HttpOnly; o navegador o envia sozinho (same-origin).

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({})) as { error?: string } & T;
  if (!res.ok || data.error) {
    throw new Error(data.error ?? "Algo deu errado. Tente de novo.");
  }
  return data;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const api: any = new Proxy({}, {
  get(_target, name) {
    if (typeof name !== "string" || name === "then") return undefined;
    return async (args: unknown) => {
      const { data } = await postJson<{ data: unknown }>("/actions", { action: name, args: args ?? {} });
      return data;
    };
  },
});

export const authApi = {
  register: (args: unknown) => postJson<{ ok: true }>("/api/auth/register", args),
  login: (args: unknown) => postJson<{ ok: true }>("/api/auth/login", args),
  logout: () => postJson<{ ok: true }>("/api/auth/logout", {}),
  changePassword: (args: unknown) => postJson<{ ok: true }>("/api/auth/change-password", args),
  forgotPassword: (args: unknown) => postJson<{ ok: true; message: string }>("/api/auth/forgot-password", args),
  resetPassword: (args: unknown) => postJson<{ ok: true }>("/api/auth/reset-password", args),
};

export async function uploadMedia(file: File): Promise<{ url: string }> {
  const form = new FormData();
  form.append("file", file);
  const res = await fetch("/api/media", { method: "POST", credentials: "same-origin", body: form });
  const data = await res.json().catch(() => ({})) as { error?: string; url?: string };
  if (!res.ok || !data.url) throw new Error(data.error ?? "Não foi possível enviar a imagem.");
  return { url: data.url };
}
