// Monta o site público (cloudflare/dist) reaproveitando a interface do
// espaço Muse (client/src/App.tsx), trocando apenas:
//   ./api                    -> cloudflare/client/api.ts (fala com o Worker)
//   @hatch/space-sdk/client  -> shim sem iframe/presença da plataforma
//   @hatch/space-sdk/fields  -> shim (limites validados no Worker)
// Uso: bun run build   (dentro de cloudflare/)
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindPlugin from "bun-plugin-tailwind";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const outdir = join(here, "dist");

const aliasPlugin = {
  name: "livrepedia-aliases",
  setup(build) {
    build.onResolve({ filter: /^@hatch\/space-sdk\/client$/ }, () => ({
      path: join(here, "client/space-sdk-shim.tsx"),
    }));
    build.onResolve({ filter: /^@hatch\/space-sdk\/fields$/ }, () => ({
      path: join(here, "client/fields-shim.ts"),
    }));
    build.onResolve({ filter: /^\.\/api$/ }, (args) => {
      if (args.importer.endsWith(join("client", "src", "App.tsx"))) {
        return { path: join(here, "client/api.ts") };
      }
      return undefined;
    });
    // O import macro do SDK é resolvido pelo Bun antes dos aliases e quebra
    // fora do espaço Muse; troca pelo shim direto no fonte do App.
    build.onLoad({ filter: /client\/src\/App\.tsx$/ }, async (args) => {
      const { readFile } = await import("node:fs/promises");
      const contents = (await readFile(args.path, "utf8")).replace(
        'import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };',
        `import { actionFields } from ${JSON.stringify(join(here, "client/fields-shim.ts"))};`,
      );
      return { contents, loader: "tsx" };
    });
  },
};

await rm(outdir, { force: true, recursive: true });
const result = await Bun.build({
  entrypoints: [join(here, "client/index.html")],
  outdir,
  minify: true,
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  naming: {
    asset: "assets/[name]-[hash].[ext]",
    chunk: "assets/[name]-[hash].[ext]",
    entry: "[name].[ext]",
  },
  plugins: [aliasPlugin, tailwindPlugin],
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  throw new Error("build do site público falhou");
}

// Trava contra regressão do design quebrado: se o Tailwind não varrer o
// App.tsx (fonte declarada com @source em client/src/theme.css), o CSS sai
// quase vazio e a página perde todo o layout. Falha o build nesse caso.
const cssOutputs = result.outputs.filter((o) => o.path.endsWith(".css"));
const cssText = (await Promise.all(cssOutputs.map((o) => o.text()))).join("\n");
for (const marker of [".sr-only", ".flex-wrap", ".grid", ".max-w-5xl"]) {
  if (!cssText.includes(marker)) {
    throw new Error(
      `CSS gerado sem a classe ${marker} (${cssText.length} bytes): ` +
      "o Tailwind não varreu client/src/App.tsx; confira o @source em client/src/theme.css",
    );
  }
}

// Bun emite URLs de assets importados sem o prefixo assets/; corrige.
const { basename } = await import("node:path");
const assetFiles = result.outputs.filter((o) => o.kind === "asset").map((o) => basename(o.path));
for (const output of result.outputs) {
  if (!/\.(js|css|html)$/.test(output.path)) continue;
  let text = await output.text();
  let changed = false;
  for (const name of assetFiles) {
    const bare = `./${name}`;
    if (text.includes(bare)) {
      text = text.split(bare).join(`./assets/${name}`);
      changed = true;
    }
  }
  // A página é servida na raiz; caminhos relativos viram absolutos para
  // funcionar também quando o SPA responde em rotas profundas.
  if (output.path.endsWith(".html")) {
    text = text.replaceAll('src="./assets/', 'src="/assets/').replaceAll('href="./assets/', 'href="/assets/');
    changed = true;
  }
  if (changed) await Bun.write(output.path, text);
}

// O bundle JS (~300 KB) é dividido em pedaços de 24 KB
// (assets/piece-<hash>-NN.js) e o Worker os remonta ao servir
// /assets/app-<hash>.js (ver src/index.ts). Motivo: o upload direto de
// assets via API, usado para publicar sem Wrangler, recusa arquivos
// grandes (HTTP 500 acima de ~40 KB neste ambiente); pedaços pequenos
// sobem sem problema e o navegador recebe um script só, como sempre.
{
  const { readFile, readdir, unlink } = await import("node:fs/promises");
  const assetsDir = join(outdir, "assets");
  const bundleName = (await readdir(assetsDir)).find((n) => /^index-.+\.js$/.test(n));
  if (!bundleName) throw new Error("bundle JS não encontrado em dist/assets");
  const hash = bundleName.replace(/^index-/, "").replace(/\.js$/, "");
  const bundle = await readFile(join(assetsDir, bundleName));
  const PIECE = 24 * 1024;
  let pieces = 0;
  for (let off = 0; off < bundle.length; off += PIECE, pieces++) {
    const name = `piece-${hash}-${String(pieces).padStart(2, "0")}.js`;
    await writeFile(join(assetsDir, name), bundle.subarray(off, off + PIECE));
  }
  const indexPath = join(outdir, "index.html");
  const html = await readFile(indexPath, "utf8");
  if (!html.includes(`/assets/${bundleName}`)) {
    throw new Error("index.html não referencia o bundle JS esperado");
  }
  await writeFile(indexPath, html.replaceAll(`/assets/${bundleName}`, `/assets/app-${hash}.js`));
  await unlink(join(assetsDir, bundleName));
  console.log(`bundle JS dividido em ${pieces} pedaços (app-${hash}.js)`);
}

// Cabeçalhos de segurança para os arquivos estáticos (Static Assets).
await writeFile(join(outdir, "_headers"), `/*
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  X-Frame-Options: DENY
  Permissions-Policy: camera=(), microphone=(), geolocation=()
  Content-Security-Policy: default-src 'self'; script-src 'self' https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`);
console.log(`site público pronto em ${outdir} (${result.outputs.length} arquivos)`);
