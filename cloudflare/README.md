# Brasilpédia no Cloudflare (plano gratuito)

A Brasilpédia pública roda inteira no plano gratuito da Cloudflare:

| Peça | Serviço | Limite gratuito | Para quê |
|---|---|---|---|
| Site + API | Workers + Static Assets | 100 mil requisições/dia; arquivos estáticos ilimitados | Interface e ações da wiki |
| Banco | D1 `livrepedia` | 5 GB; 5 milhões de leituras/dia; 100 mil escritas/dia | Artigos, revisões, contas, sessões, cargos |
| Imagens | R2 `livrepedia-media` | 10 GB/mês, sem taxa de saída | Uploads de imagens dos artigos |
| Anti-robô | Turnstile | gratuito | Login e cadastro |

Endereço atual: <https://livrepedia.joaoms-mattos.workers.dev>

## Login seguro

- Conta com e-mail + senha. A senha nunca é guardada: só o hash
  PBKDF2-HMAC-SHA256 com salt único por usuário (100 mil iterações, o máximo
  que o WebCrypto do Workers aceita).
- Sessão com token aleatório de 32 bytes; no banco fica só o SHA-256 do
  token. Cookie `HttpOnly`, `Secure`, `SameSite=Lax`, 30 dias.
- Limite de tentativas de login/cadastro por IP e por e-mail, mensagem de
  erro genérica (não revela se o e-mail existe) e tempo de resposta igual
  para conta inexistente.
- Turnstile no login e no cadastro; proteção CSRF conferindo `Origin` e
  `Sec-Fetch-Site`; cabeçalhos de segurança (CSP, `X-Frame-Options: DENY`,
  `nosniff`) na página e nas respostas da API/mídia.
- O e-mail serve só para entrar: nunca é exibido. Contribuições são
  assinadas com pseudônimo, como no espaço Muse.
- Cadastro com **confirmação de senha** (campo “Confirmar senha” conferido
  na tela e no Worker antes do Turnstile, para erro de digitação não
  consumir o token anti-robô), indicador de força, requisitos visíveis e
  mostrar/ocultar senha. A troca de senha tem a mesma confirmação.
- **Gerador de pseudônimos** estilo Reddit inspirado em autores
  brasileiros (`AssisCurioso_4821`, `LispectorSonhadora`,
  `RosaDoSertao_77`): sobrenome do autor + palavra temática da obra ou
  palavra engraçada + número opcional, com verificação de disponibilidade
  (`checkPseudonym`) e unicidade garantida no cadastro e no perfil
  (sem diferenciar maiúsculas/acentos; se estiver em uso, sugere variante
  com número). É homenagem declarada na tela, editável livremente.
- Trocar a senha encerra as outras sessões. Bloquear um colaborador também.
- Imagens: até 5 MB por arquivo (PNG/JPEG/GIF/WebP), 200 MB por
  colaborador e trava total de 9 GB para não passar dos 10 GB gratuitos
  do R2 sem perceber (acima disso o R2 cobra por GB).

### Primeira conta (burocrata)

Quem hospeda a wiki se cadastra com o **código de fundação**
(segredo `BOOTSTRAP_TOKEN` do Worker): na tela "Criar conta", clique em
"Tenho um código de fundação ou de convite" e cole o código. Essa conta
vira burocrata; o código deixa de funcionar depois que já existe um
burocrata. Guarde o código como uma senha e não o compartilhe. Para
trocar o código de fundação, basta atualizar o segredo
(`wrangler secret put BOOTSTRAP_TOKEN`) — o antigo é revogado na hora.

O código é curto e sem caracteres ambíguos (sem `0/O`, `1/l/I`), no
formato `fundacao-XXXX-XXXX-XXXX-XXXX`, e a conferência ignora
maiúsculas, hífens, espaços e caracteres invisíveis de um copiar-colar:
digitar à mão ou colar de outro aparelho não invalida o código por
formatação. A recusa distingue código que não confere de código já
utilizado (já existe burocrata) e registra só a razão no log do Worker,
nunca o código digitado.

### Códigos temporários de convite

Depois da primeira conta, o caminho normal são os **códigos temporários
de convite**, gerados no painel de administração (Administração →
"Códigos temporários de convite"), sem rebuild nem segredo novo:

- Administradores geram códigos de editor/revisor; burocratas, de
  qualquer cargo (inclusive administrador e burocrata).
- Cada código tem validade configurável (1 hora, 24 horas, 7 ou 30
  dias), limite de usos (1 a 100, uso único é o padrão), nota opcional
  e pode ser **revogado a qualquer momento**.
- O código completo (`convite-…`) é mostrado uma única vez, na criação;
  no D1 fica só o SHA-256 dele. A listagem mostra só o prefixo, o
  status (ativo/expirado/revogado/esgotado), quem gerou, quem usou e
  quem revogou.
- Quem se cadastra com um código já entra com o cargo concedido; quem já
  tem conta resgata o código no perfil. Falhar no anti-robô não consome
  o código — o uso só é registrado quando a conta é criada ou o resgate
  é concluído.

## Como publicar (deploy)

Pré-requisitos: conta Cloudflare gratuita, [Bun](https://bun.sh) e login do
Wrangler (`bunx wrangler login`).

```bash
cd cloudflare
bun install

# 1) Banco e bucket (uma vez só; já existem na conta atual)
bunx wrangler d1 create livrepedia          # anote o database_id no wrangler.jsonc
bunx wrangler r2 bucket create livrepedia-media
bun run db:migrate:remote

# 2) Segredos (nunca vão para o repositório)
bunx wrangler secret put BOOTSTRAP_TOKEN    # código de fundação, longo e aleatório
bunx wrangler secret put TURNSTILE_SECRET   # segredo do widget Turnstile

# 2b) Opcional — "Esqueci minha senha" (plano gratuito):
#     Configure RESEND_API_KEY (Resend: 3.000/mês) OU BREVO_API_KEY (Brevo: 300/dia)
#     e o remetente verificado em EMAIL_FROM (ex.: noreply@seudominio.com.br).
bunx wrangler secret put RESEND_API_KEY     # ou: bunx wrangler secret put BREVO_API_KEY
bunx wrangler secret put EMAIL_FROM

# 3) Chave pública do Turnstile em vars.TURNSTILE_SITE_KEY (wrangler.jsonc),
#    com o domínio do site liberado no widget.

# 4) Publicar
bun run deploy
```

`bun run deploy` monta o site em `cloudflare/dist` (reaproveitando a
interface de `../client/src/App.tsx`, trocando só o cliente de API) e sobe
o Worker com os bindings de D1, R2 e Static Assets.

Detalhe do build: o bundle JS (~300 KB) é dividido em pedaços de 24 KB
(`dist/assets/piece-<hash>-NN.js`) e o Worker os remonta ao servir
`/assets/app-<hash>.js`. Isso permite publicar também pelo upload direto
de assets da API da Cloudflare (sem Wrangler), que neste ambiente recusa
arquivos grandes com HTTP 500; para o navegador é um script só, com cache
imutável pelo hash no nome.

Para desenvolver localmente: copie `.dev.vars.example` para `.dev.vars`,
rode `bun run db:migrate:local` e `bun run dev`.

### Deploy automático (GitHub Actions)

O workflow [`.github/workflows/deploy-cloudflare.yml`](../.github/workflows/deploy-cloudflare.yml)
roda `tsc --noEmit` e `bun run build` em todo PR/push para `main`. No `push`
para `main`, ele também aplica as migrações do D1 e publica o Worker via
Wrangler.

Para ativar, cadastre dois segredos no repositório (**Settings → Secrets and
variables → Actions**):

- `CLOUDFLARE_API_TOKEN`: token da Cloudflare com permissão de editar Workers e D1.
- `CLOUDFLARE_ACCOUNT_ID`: ID da sua conta Cloudflare.

Os segredos de execução do app (`BOOTSTRAP_TOKEN`, `TURNSTILE_SECRET`,
`RESEND_API_KEY`/`BREVO_API_KEY`, `EMAIL_FROM`) continuam guardados direto
no Worker via `wrangler secret put`.

## Estrutura

```
src/index.ts          Worker: ações da wiki, login, mídia, cabeçalhos
client/main.tsx       entrada do site público (mesma interface do espaço)
client/api.ts         cliente que fala com o Worker (/actions, /api/auth/*)
client/*-shim.*       substitutos do SDK do Muse para o site público
build.mjs             monta cloudflare/dist com Bun + Tailwind
migrations/           esquema do D1
wrangler.jsonc        Worker, Static Assets, D1, R2 e variáveis públicas
```

## Domínio próprio (opcional)

Com um domínio na Cloudflare (plano gratuito), basta adicionar uma rota
customizada ao Worker `livrepedia` (Workers → livrepedia → Settings →
Domains & Routes) e liberar o domínio no widget do Turnstile. Nenhuma
mudança de código é necessária.
