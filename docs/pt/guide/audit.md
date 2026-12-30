# Seu Supabase está vazando?

Row Level Security é fácil de errar e fácil de esquecer. Uma tabela criada com pressa, uma policy
colada de um chat, um grant `ALL` que ninguém revisou: qualquer um deles pode deixar dados legíveis
ou graváveis por quem não deveria. `npx accessnexus audit` responde a uma pergunta sobre um banco
**em produção**: *quem alcança os seus dados, e como?*

Não precisa de arquivo de schema, é somente leitura e nunca lê dados de linhas.

## O que ele mostra

```bash
npx accessnexus audit --project-ref <ref>     # precisa de SUPABASE_ACCESS_TOKEN
```

A saída tem duas partes.

**A matriz de acesso.** Uma linha por tabela, com o que `anon` (sem login) e `authenticated`
(qualquer usuário logado) podem ler e escrever. Cada célula é um escopo:

| Escopo | Significado |
| --- | --- |
| `none` | Sem acesso. Tabela com RLS ligado e sem policy nega tudo. |
| `own` | Só as linhas do próprio usuário (por exemplo `user_id = auth.uid()`). |
| `tenant` | Linhas das organizações das quais o usuário faz parte. |
| `filtered` | Todas as linhas que passam por um filtro de coluna (`is_active`, `status = 'published'`, `deleted_at IS NULL`). Para `anon` continua sendo exposição, nunca "seguro". |
| `all` | Todas as linhas. Para `anon`, é a tabela inteira para quem tiver a chave pública. |
| `unclassified` | Uma policy que a auditoria não conseguiu entender. Verifique à mão. |

**Os buracos.** Achados com severidade. O comando sai com código `1` quando há exposição crítica, então
pode barrar um deploy.

| O quê | Achados |
| --- | --- |
| Tabelas e policies | `RLS_DISABLED`, `ANON_WRITE_ALL`, `ANON_READ_ALL`, `ANON_READ_FILTERED`, `AUTHENTICATED_WRITE_ALL`, `GRANTS_WITHOUT_POLICIES`, `FORCE_RLS_MISSING`, `UNCLASSIFIED_POLICY` |
| Funções | `FUNCTION_NULL_BYPASS`, `FUNCTION_HARDCODED_KEY`, `ANON_FUNCTION_WRITE`, `ANON_FUNCTION_READ`, `AUTHENTICATED_FUNCTION_WRITE`, `AUTHENTICATED_FUNCTION_READ` |
| Colunas | `SENSITIVE_COLUMN_WRITABLE`, `SENSITIVE_COLUMN_REVIEW` |
| Storage | `STORAGE_ANON_WRITE`, `STORAGE_AUTHENTICATED_WRITE`, `STORAGE_ANON_READ`, `STORAGE_AUTHENTICATED_READ` |

### Funções que ignoram o RLS {#functions-that-bypass-rls}

Uma função `SECURITY DEFINER` roda como o dono dela, então o RLS não vale lá dentro, e o Supabase deixa o
`anon` chamar toda função de `public`, a menos que você revogue. A auditoria lê cada corpo como texto e aponta
as que mexem em dados sem olhar quem chama (`auth.uid()`, `auth.jwt()` ou uma função sua que faça isso).
Algumas são públicas de propósito, como um formulário de agendamento: veja como o app chama a função antes de
revogar.

`FUNCTION_NULL_BYPASS` é crítico. Esta checagem parece certa e deixa qualquer um entrar:

```sql
IF admin_key <> 'o-segredo' THEN RAISE EXCEPTION 'negado'; END IF;
```

Com `admin_key = null` a comparação dá null, não verdadeiro, então nada é recusado. `ALTER FUNCTION ... STRICT`
fecha o furo. Melhor ainda: cheque `auth.uid()` e um papel em vez de uma chave compartilhada.

### Colunas que o RLS não protege {#columns-rls-does-not-protect}

"O usuário edita o próprio perfil" também deixa ele editar `role`, `is_admin`, `plan` ou `subscription_status`
naquela linha, porque o RLS limita linhas, não colunas. A auditoria se guia pelo **nome** da coluna, então nomes
incomuns escapam. Trave as colunas com [`trigger.lockColumns`](/pt/api/trigger#lockcolumns) ou com grants por coluna.

### Policies do Storage {#storage-policies}

As policies de `storage.objects` são sempre checadas. Uma policy que só compara `bucket_id` deixa qualquer
usuário logado trocar ou apagar os arquivos de todos, mesmo com uma policy mais restrita ao lado: policies
permissivas são somadas com OR.

Os achados saem do pior para o menor (critical, high, medium, review, low, info) sob uma linha com a
contagem por severidade. Um achado low ou info que se repete em quatro ou mais tabelas (tipicamente
`FORCE_RLS_MISSING`, que é `info`: `anon` e `authenticated` não são donos da tabela, então não é
exposição da API) aparece uma vez, com os nomes das tabelas, e o mesmo vale para funções com o mesmo aviso; o `--json` mantém uma entrada por tabela.

Alguns achados trazem `note` (JSON `note`, linha `note:` no texto) com um aviso a ler antes de aplicar o `fix` de uma linha. Antes de ativar o FORCE em `FORCE_RLS_MISSING`, verifique as funções SECURITY DEFINER, triggers e views do dono da tabela que leem a tabela: hoje elas ignoram o RLS e, com FORCE, podem retornar vazio ou falhar. Teste antes numa cópia ou staging (schemas gerados pelo AccessNexus já levam isso em conta). Em `GRANTS_WITHOUT_POLICIES`, revogue só se nada além do service role (backend) precisar dos grants; confira no código do app.

Os demais achados são listados um a um. Um `UNCLASSIFIED_POLICY` mostra a
expressão SQL (espaços colapsados, cortada em cerca de 300 caracteres), os roles da policy e as
funções custom que ela chama. Para essas funções a auditoria também lê o catálogo (`pg_proc`, sem dados
de linhas) e acrescenta uma linha como `app_can_read(): SECURITY DEFINER, uses auth.uid()`
ou `get_x(): not found in the catalog (extension/built-in?)`, além de `functionInfo` (com os primeiros ~300
caracteres do corpo) no `--json`. É só contexto: a policy continua `unclassified` e revisar o corpo segue
manual. Esses detalhes ficam só na saída local; nunca vão para snapshots `--out` nem para a telemetria.

Os schemas gerenciados pelo Supabase (`auth`, `storage`, `realtime`, `extensions`, `graphql`, `vault`, `cron`, ...)
ficam de fora por padrão, para o relatório mostrar as suas tabelas (as policies do Storage são a exceção); a saída e o JSON (`schemas.excluded`)
nomeiam o que foi pulado. Use `--include-system-schemas` para auditá-los também.

## Três formas de olhar

| Modo | Flag | O que lê | Precisa de |
| --- | --- | --- | --- |
| A | `--project-ref <ref>` | O catálogo, pelo endpoint somente leitura da Management API do Supabase. | `SUPABASE_ACCESS_TOKEN`. Sem senha do banco. |
| B | `--db-url <url>` | O catálogo, em transação somente leitura. | Uma URL Postgres. Use um role somente leitura. |
| C | `--project-url <url> --i-own-this` | O que um visitante anônimo consegue buscar pela API pública: **contagem** de linhas e **nomes** de colunas. | A chave anon em `ACCESSNEXUS_ANON_KEY`. |

Os modos A e B olham policies e grants por dentro. O modo C olha por fora, como um atacante, e
confirma que a tabela está de fato acessível. Ele faz uma requisição `HEAD` por tabela com
`Prefer: count=exact`, então nenhum valor de linha é recebido. Tem limite de taxa e de requisições,
e recusa chave service-role. Só roda com `--i-own-this`: audite o seu próprio projeto.

O modo C pode ser combinado com A ou B. O resultado traz as duas visões, e um achado
`EXPOSED_TO_VISITOR` marca cada tabela em que um visitante consegue ler pelo menos uma linha. Uma tabela com 0 linhas visíveis não é achado, mas também não prova segurança (o RLS pode estar escondendo linhas, ou a tabela pode estar vazia); a matriz a mostra como "none visible".

## O ciclo de correção

O `audit` acha o problema, e o resto do AccessNexus corrige no código, não no painel:

```bash
npx accessnexus audit --project-ref <ref>   # 1. achar os buracos
npx accessnexus init --db-url "$DB_URL"     # 2. importar o banco como schema (fail-closed)
# 3. edite accessnexus.schema.ts: troque as policies abertas por policy.isOwner, belongsTo, ...
npx accessnexus generate                    # 4. regenerar migrations e RLS
npx accessnexus push                        # 5. aplicar
npx accessnexus audit --project-ref <ref>   # 6. confirmar que os buracos sumiram
```

O `init --db-url` importa policies de forma fail-closed: roles que não consegue mapear ficam
restritivos, e ele nunca escreve `policy.public()` para uma policy que não foi concedida a `public`.
Com `--json`, o `audit` também imprime um bloco `remediation` com esses passos, para que um agente
de código rode o ciclo sozinho.

## Pegue regressões em pull requests

Salve um snapshot e compare dois. Um snapshot guarda só escopos, notas e ids de achados: sem dados
de linhas e sem detalhes de conexão.

```bash
npx accessnexus audit --out base.json --db-url "$BASE_DB_URL"
npx accessnexus audit --out head.json --db-url "$HEAD_DB_URL"
npx accessnexus audit diff base.json head.json
```

O `audit diff` funciona offline. Ele relata escopos que ampliaram ou reduziram, tabelas
adicionadas ou removidas, RLS desligado e achados novos ou resolvidos. Sai com `1`
(`AUDIT_ACCESS_WIDENED`) quando o acesso foi ampliado, o RLS foi desligado, uma tabela nova ficou
exposta ou surgiu um achado crítico novo. Use `--allow-widening` quando a mudança for intencional.

### GitHub Action

O repositório traz uma composite action que audita os bancos base e head e publica o diff como
comentário no pull request (atualizando-o a cada push). Aponte o head para um **banco de preview ou
branch**: a auditoria lê o que está implantado, não o seu arquivo de schema.

```yaml
name: access-diff
on: pull_request

permissions:
  contents: read
  pull-requests: write

jobs:
  access-diff:
    runs-on: ubuntu-latest
    steps:
      - uses: accessnexus/accessnexus@main # fixe uma tag ou commit em uso real
        with:
          base-db-url: ${{ secrets.BASE_DB_URL }}
          head-db-url: ${{ secrets.PREVIEW_DB_URL }}
          # allow-widening: 'true'   # relata, mas não falha
```

Para o modo A use `base-project-ref`, `head-project-ref` e `access-token`. Use credenciais somente
leitura. Os segredos chegam à action só por `env`, e o comentário contém nomes de tabelas, escopos e
ids de achados, nunca dados de linhas. Inputs: `base-db-url`, `head-db-url`, `base-project-ref`,
`head-project-ref`, `access-token`, `allow-widening`, `comment`, `github-token`, `version`.

Em pull requests de forks os secrets do repositório não estão disponíveis: rode essa verificação só
para branches do mesmo repositório.

## O que a auditoria não promete

- **Os escopos são heurísticos.** A auditoria lê as expressões das policies como texto e classifica
  os formatos comuns (dono por `auth.uid()`, subconsultas de membership, checagem de role). Ela não
  executa suas policies, então pode superestimar ou subestimar. Uma checagem de `role`, por exemplo,
  aparece como `all` para `authenticated`, um limite superior.
- **Dono por consulta.** `user_id = (SELECT id FROM users WHERE auth_id = auth.uid())` (com filtros simples
  de coluna e `AND user_id IS NOT NULL`, se houver) conta como `own`; com `OR`, funções, joins, negação ou
  tabela com cara de membership não conta (esta última é `tenant`).
- **Não classificado nunca é seguro.** O que ela não reconhece (negações, funções incomuns, joins
  complexos) vira `unclassified` e um achado `review`. Ela falha fechada.
- **Ela diz o que não checou.** Todo relatório termina com "Not checked by this audit", também no `--json` em
  `coverage.notChecked`: views, se uma função que menciona `auth.uid()` checa de verdade, se um bucket é
  público, Edge Functions e o código do app.
- **Auditoria limpa não é prova.** O corpo das funções é lido como texto, não executado. Para garantias reais sobre suas regras, escreva
  [testes de RLS](/pt/guide/testing).
- **O modo C só vê o que `anon` vê.** Ele não diz nada sobre usuários logados.
- O endpoint da Management API usado pelo modo A está em beta.

Veja a [referência do comando `audit`](/pt/api/cli#audit) para todas as flags e o formato do JSON, e
[Erros](/pt/api/errors) para os códigos `AUDIT_*`.
