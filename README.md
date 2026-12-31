# Brasilpédia

**A enciclopédia livre do Brasil.**

Uma wiki geral colaborativa, inspirada na Wikipédia, para artigos sobre qualquer assunto — com liberdade criativa, privacidade por pseudônimo, cargos de administração e todo o conteúdo contribuído sob [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/deed.pt).

## O que ela faz

- **Artigos sobre qualquer assunto**, com busca, categorias, mudanças recentes e artigo aleatório
- **Editor com pré-visualização**, links internos no estilo `[[artigo]]` (links vermelhos para artigos que ainda não existem) e formatação leve (`## títulos`, `**negrito**`, listas, citações)
- **Histórico completo**: cada edição vira uma revisão, com leitura de revisões antigas e reversão
- **Página de discussão** por artigo e **lista de artigos vigiados**
- **Cargos de administração**: editor < revisor < administrador < burocrata
  - Revisor: reverter edições, remover comentários, semiproteger artigos
  - Administrador: excluir/restaurar artigos, proteção total, bloquear colaboradores, conceder editor/revisor
  - Burocrata: conceder qualquer cargo (o dono do espaço é sempre burocrata)
- **Códigos temporários de convite**: no painel de administração, administradores e burocratas geram códigos com validade (1 hora a 30 dias), limite de usos e cargo concedido, revogáveis a qualquer momento. Só o hash do código é guardado; o valor completo aparece uma vez, na criação, e a listagem mostra só o prefixo, quem gerou e quem usou. Quem se cadastra com um código (site público) ou o resgata no perfil já recebe o cargo.
- **Proteção de artigos**: aberta, semiprotegida (revisor+) ou protegida (administrador+)
- **Privacidade**: ninguém é identificado pelo nome real. Cada colaborador usa um pseudônimo único (com verificação de disponibilidade), pode tornar o perfil privado e esconder a lista de contribuições. Identificadores internos nunca são expostos; perfis usam IDs públicos opacos.
- **Gerador de pseudônimos**: no cadastro e no perfil, o botão “Gerar pseudônimo” sugere nomes aleatórios estilo Reddit inspirados em autores brasileiros — sobrenome do autor + palavra temática da obra ou palavra engraçada + número opcional, ex.: `AssisCurioso_4821`, `LispectorSonhadora`, `RosaDoSertao_77`. É homenagem declarada, editável livremente, e dá para gerar de novo quantas vezes quiser.
- **Licença**: toda publicação (artigo ou comentário) exige aceitar licenciar a contribuição sob CC BY-SA 4.0, com atribuição aos contribuidores pelo histórico de revisões.

## Estrutura

Este é um espaço TypeScript do Muse (React + ações tipadas no servidor + Drizzle/SQLite):

```
client/src/App.tsx      interface da wiki (página inicial, artigo, editor, discussão, histórico, administração)
client/src/api.ts       cliente RPC tipado
client/src/theme.css    tema claro/escuro no estilo Wikipédia
server/src/actions.ts   ações do servidor (artigos, revisões, comentários, cargos, privacidade)
server/src/schema.ts    esquema do banco (colaboradores, artigos, revisões, comentários, vigiados)
drizzle/                migrações SQL
space.json              metadados do espaço
```

O banco de dados (`app.db`), builds e arquivos internos da plataforma não fazem parte deste repositório — só o código-fonte.

## Versão pública no Cloudflare

A mesma wiki roda como site público, tudo no plano gratuito da Cloudflare:
**Workers + Static Assets** (site e API), **D1** `livrepedia` (banco),
**R2** `livrepedia-media` (imagens dos artigos) e **Turnstile** (anti-robô
no login/cadastro), em <https://livrepedia.joaoms-mattos.workers.dev>.

Ler é livre sem conta. Para contribuir, a pessoa cria uma conta gratuita
(e-mail + senha com hash PBKDF2 e salt, sessão com cookie seguro) e assina
com pseudônimo — o e-mail nunca é exibido. O cadastro tem confirmação de
senha (os dois campos precisam coincidir, com indicador de força,
requisitos visíveis e mostrar/ocultar) e o gerador de pseudônimos
literários descrito acima. A primeira conta de burocrata é
criada com um código de fundação guardado como segredo do Worker;
depois disso, novos cargos são concedidos com os códigos temporários
de convite do painel de administração.

Detalhes de arquitetura, limites do plano gratuito e passo a passo de
deploy: [`cloudflare/README.md`](cloudflare/README.md).

## Licença do conteúdo

O conteúdo contribuído para a Brasilpédia é licenciado sob [Creative Commons Atribuição-CompartilhaIgual 4.0 Internacional (CC BY-SA 4.0)](https://creativecommons.org/licenses/by-sa/4.0/deed.pt): você pode compartilhar e adaptar, inclusive comercialmente, desde que dê crédito aos contribuidores, indique alterações e licencie as contribuições sob a mesma licença.
