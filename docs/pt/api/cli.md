# CLI

Referência completa do comando `accessnexus`. Fluxo de trabalho e exemplos: [guia da CLI](/pt/guide/cli).

```sh
npx accessnexus <command> [flags]
npx accessnexus <command> --help
```

| Comando | Para que serve | Mexe no banco |
| --- | --- | --- |
| [`init`](#init) | Configura o AccessNexus num projeto (schema, config, wrappers do SDK, AGENTS.md) | só com introspecção (somente leitura) |
| [`validate`](#validate) | Verifica o schema sem gravar nada | só com `--against-db` (com rollback) |
| [`simulate`](#simulate) | Roda os testes de acesso contra o schema: quem pode e quem não pode fazer o quê | não |
| [`diff`](#diff) | Mostra o que o `generate` mudaria, sem gravar | não |
| [`generate`](#generate) | Grava migrations, policies de RLS, triggers, RPCs e o SDK tipado | não |
| [`push`](#push) | Aplica o SQL gerado no banco | sim |
| [`migration`](#migration) | `discard` da migration mais nova não aplicada, ou cria uma migration de dados (`data`, backfill) | `discard`: checagem somente leitura |
| [`test-db`](#test-db) | Sobe ou remove um Postgres Supabase local descartável (Docker) para testes de RLS | só um container local |
| [`audit`](#audit) | Auditoria de acesso somente leitura de um banco no ar | somente leitura (só catálogo) |
| [`seed`](#seed) | Insere os dados de seed | sim |
| [`help`](#help-and-version) | Mostra a ajuda (também `--help`, `-h` ou sem comando) | não |
| [`version`](#help-and-version) | Imprime a versão instalada (também `--version`, `-v`) | não |

## Flags globais {#global-flags}

Aceitas por todos os comandos.

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--json` | boolean | `false` | Imprime exatamente um objeto JSON no stdout; sem cores, sem saída de progresso. |
| `--verbose` | boolean | `false` | Saída de debug no stderr e stack traces nos erros. O mesmo que `DEBUG=accessnexus`. |
| `--help`, `-h` | boolean | `false` | Mostra a ajuda do comando (com `--json`: a ajuda em JSON). |
| `--config <path>` | string | `accessnexus.config.{ts,js,mjs}` no cwd | Arquivo de config. Um caminho explícito inexistente gera `CONFIG_NOT_FOUND`. |

## Parsing de flags {#flag-parsing}

- As flags são estritas por comando: uma flag desconhecida gera `UNKNOWN_FLAG` (com sugestão do tipo "você quis dizer"), um argumento posicional gera `UNEXPECTED_ARGUMENT`.
- Flags de string aceitam `--flag value` e `--flag=value`. Valor ausente (fim do argv, ou o próximo token começa com `--`) gera `MISSING_FLAG_VALUE`.
- Flags booleanas não recebem valor: `--flag=x` gera `INVALID_FLAG_VALUE`.
- Aliases curtos: `-h` (`--help`), `-y` (`--yes`, só no `init`).
- Flags negativas são declaradas como tal (`--no-introspect`, `--no-agents`); não existe um `--no-<flag>` genérico.

## Resolução da config {#config-resolution}

1. `--config <path>`, se informado; senão, o primeiro entre `accessnexus.config.ts`, `accessnexus.config.js`, `accessnexus.config.mjs` no diretório atual. Não ter arquivo de config tudo bem: valem os padrões.
2. O arquivo é empacotado com esbuild e importado; o default export (ou o namespace do módulo) precisa ser um objeto (`CONFIG_INVALID`).
3. Os valores são combinados, com as flags primeiro:

| Configuração | Precedência |
| --- | --- |
| Arquivo de schema | `--schema` > `config.schema` > `./accessnexus.schema.ts` |
| Arquivo de seed (`seed`) | `--seed <path>` > `config.seed` > `./accessnexus.seed.ts` |
| Arquivo de testes de acesso (`simulate`) | `--access <path>` > `config.access` > `./accessnexus.access.ts` |
| Pastas de saída | `--output <dir>` (todas as categorias dentro de `<dir>`, pastas da config ignoradas) > `config.output.<category>` > `config.output.dir/<category>` > `./generated/<category>` |
| Prefixo das policies | `config.adapterOptions.policyPrefix` > `--prefix` > `config.naming.policyPrefix` > `accessnexus` |
| Só SQL / só SDK | `--sql-only` / `--sdk-only` ou `config.generate.sqlOnly` / `sdkOnly`; passar as duas flags gera `INVALID_FLAGS` |
| URL do banco | veja [URL do banco](#database-url) |

Todos os caminhos são resolvidos a partir do diretório de trabalho atual. Antes de rodar um comando, `.env` e `.env.local` do diretório atual são carregados; variáveis já definidas no ambiente não são sobrescritas.

## init

Configura o AccessNexus no projeto atual: `accessnexus.schema.ts` (template, ou importado do banco), `accessnexus.config.ts`, arquivos de wrapper do SDK, um script npm `accessnexus` e um bloco do AccessNexus no `AGENTS.md` (mais uma referência no `CLAUDE.md`, se ele existir).

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--yes`, `-y` | boolean | `false` | Não interativo: aceita os padrões, nunca pergunta. Obrigatório quando o stdin não é um TTY ou com `--json` (`INIT_NOT_INTERACTIVE`). |
| `--src <dir>` | string | detectado (`src` ou `.`) | Pasta de código-fonte. |
| `--sdk <dir>` | string | `<src>/lib/accessnexus` | Pasta de saída do SDK. |
| `--prefix <name>` | string | `accessnexus` | Prefixo dos nomes de policies. |
| `--db-url <url>` | string | nenhum | URL do Postgres para importar tabelas, policies de RLS e funções. Precisa do `pg`. |
| `--no-introspect` | boolean | `false` | Não lê o banco; grava um schema de template. |
| `--install` | boolean | `false` | Com `--yes`: instala os pacotes `@supabase/*` que faltarem. |
| `--force` | boolean | `false` | Com `--yes`: sobrescreve um `accessnexus.schema.ts` existente. |
| `--no-agents` | boolean | `false` | Não grava o bloco do AccessNexus no `AGENTS.md` / `CLAUDE.md`. |

Comportamento:

- Se `accessnexus.schema.ts` existe e `--force` não foi passado, o schema é mantido, o bloco do `AGENTS.md` é atualizado e o resultado tem `status: 'already_initialized'`.
- Com `--yes` numa pasta sem `package.json`, um mínimo (`"type": "module"`) é criado.
- Fonte da introspecção, salvo `--no-introspect`: `--db-url`; senão (não interativo) uma URL em `ACCESSNEXUS_DB_URL` / `SUPABASE_DB_URL` / `DATABASE_URL`; senão a API REST, com uma URL do Supabase e uma service key vindas dos arquivos `.env*` (só tabelas, sem policies). Caso contrário, um schema de template.

## validate

Carrega e verifica o schema; não grava nada.

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--schema <path>` | string | `config.schema` ou `./accessnexus.schema.ts` | Arquivo de schema. |
| `--against-db` | boolean | `false` | Compila também o SQL gerado numa transação com rollback no banco (veja abaixo). |
| `--url <db-url>` / `--adapter <name>` / `--target <name>` | string | veja [URL do banco](#database-url) | Com `--against-db`: mesma resolução do `push`. Alias de `--url`: `--db-url`. |

Sai com `1` e `SCHEMA_VALIDATION_FAILED` quando alguma issue tem severidade `error`; warnings são listados, mas não fazem falhar. Códigos de issue: [Erros](/pt/api/errors#schema-issues).

### Compilar contra o banco (`--against-db`) {#validate-against-db}

`validate --against-db` compila tudo o que o `push` executaria, inclusive o SQL cru que as checagens estáticas não conseguem ler: condições de `policy.custom`, corpos de `trigger.custom`, corpos de RPC e expressões de `check`. Roda numa transação que sempre sofre rollback, então nada persiste. Quando o Postgres rejeita um statement, a issue é um erro `SQL_REJECTED` e o `path` dela aponta o item do schema (`rpcs.<name>`, `<table>.triggers[<i>]`, `<table>.policies.<op>`), para você corrigir o lugar certo. Pega erros de nome de coluna em SQL custom, casts inválidos e erros de sintaxe antes do `push`.

```bash
npx accessnexus validate --against-db --json
```

## simulate

Roda os testes de acesso (`accessnexus.access.ts`) contra o schema, sem banco de dados: cada teste é uma requisição da API feita por um usuário sobre uma linha, e o simulador responde, a partir das regras das policies, se o RLS permite. Guia: [Testes de acesso](/pt/guide/access-tests).

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--schema <path>` | string | `config.schema` ou `./accessnexus.schema.ts` | Arquivo de schema. |
| `--access <path>` | string | `config.access` ou `./accessnexus.access.ts` | Arquivo de testes de acesso (default export de `defineAccessTests`). |
| `--allow-undecided` | boolean | `false` | Não falha em testes que a simulação não consegue decidir sem banco. Eles continuam no relatório. |
| `--explain` | boolean | `false` | Saída em texto: imprime a árvore de regras avaliada de todos os testes, não só dos que falham. |

O schema é validado antes (`SCHEMA_VALIDATION_FAILED`). Depois o comando sai com:

| Exit | Código | Quando |
| --- | --- | --- |
| `0` | nenhum | Todo teste teve a resposta esperada. |
| `1` | `ACCESS_TESTS_FAILED` | Um teste esperava `deny` e o schema permite, ou o contrário. Tem precedência sobre testes indecisos. |
| `1` | `ACCESS_TESTS_UNDECIDED` | Nenhum teste falhou, mas algum não pôde ser decidido (coluna faltando em `row`, ou SQL fora do subconjunto avaliado) e `--allow-undecided` não foi passado. |
| `1` | `ACCESS_TESTS_NOT_FOUND`, `ACCESS_TESTS_INVALID`, `ACCESS_TESTS_LOAD_FAILED` | O arquivo não existe, tem erros (`issues` lista cada um com `path`) ou lançou exceção ao carregar. |

Em `ACCESS_TESTS_FAILED` e `ACCESS_TESTS_UNDECIDED` o JSON ainda traz o relatório completo (`summary`, `results`, `untested`).

```bash
npx accessnexus simulate --json
```

## generate

Grava migrations, policies, triggers, RPCs e o SDK. Roda antes as mesmas verificações do `validate`.

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--schema <path>` | string | `config.schema` ou `./accessnexus.schema.ts` | Arquivo de schema. |
| `--output <dir>` | string | `./generated` | Coloca todas as pastas de saída dentro de `<dir>`, sobrepondo os caminhos de saída da config. |
| `--sql-only` | boolean | `false` | Só SQL (migrations, policies, triggers, RPCs). |
| `--sdk-only` | boolean | `false` | Só o SDK tipado. |
| `--prefix <name>` | string | `accessnexus` | Prefixo dos nomes de policies. |

Saída:

| Pasta | Arquivos |
| --- | --- |
| migrations | `<UTC timestamp>__init.sql` na primeira execução, depois `<UTC timestamp>__changes.sql` quando o schema mudou; `.snapshot.json` (estado para o próximo diff). Formato do timestamp: `YYYYMMDDHHMMSS`. Nada novo quando o schema não mudou. Database mode: nenhuma. |
| policies | `<table>_rls.sql` |
| triggers | `<table>_triggers.sql` |
| rpcs | `rpcs.sql` |
| sdk | `types.ts` + `client.ts` (manual), `client.ts` (Database mode) |

Um arquivo cujo conteúdo difere só na linha `-- Generated at:` não é tocado (`unchanged`). Statements destrutivos nas migrations gravadas nesta execução são reportados em `destructive`.

O `generate` e o `diff` também adicionam o warning `NOT_NULL_COLUMN_ADDED` (em `warnings`) quando uma migration nova adiciona uma coluna `NOT NULL` sem default a uma tabela existente: o `push` falha se a tabela tiver linhas. A receita está em [Coluna obrigatória numa tabela com dados](/pt/guide/cookbook#required-column-on-a-table-with-data).

## diff

Mostra o que o `generate` mudaria; não grava nada. Rode antes do `generate`: depois dele não sobra nada para comparar.

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--schema <path>` | string | `config.schema` ou `./accessnexus.schema.ts` | Arquivo de schema. |
| `--output <dir>` | string | `./generated` | Compara com as pastas dentro de `<dir>`. |
| `--sql-only` | boolean | `false` | Só SQL. |
| `--sdk-only` | boolean | `false` | Só o SDK. |
| `--prefix <name>` | string | `accessnexus` | Prefixo dos nomes de policies. |
| `--check` | boolean | `false` | Sai com `1` e `GENERATED_OUT_OF_DATE` quando algo mudaria (para CI). Com `--against-db`: sai com `1` e `LIVE_DB_CHANGES` quando o banco mudaria. |
| `--against-db` | boolean | `false` | Plano de mudanças no banco real: ensaia o push contra o banco (veja abaixo). |
| `--url <db-url>` | string | veja [URL do banco](#database-url) | Com `--against-db`. Alias: `--db-url`. |
| `--adapter <name>` / `--target <name>` | string | nenhum | Com `--against-db`: mesma resolução do `push`. |
| `--allow-destructive` | boolean | `false` | Com `--against-db`: planeja como o `push --allow-destructive` faria (senão vira um blocker `DESTRUCTIVE_MIGRATION`). |
| `--replace-foreign-policies` / `--replace-foreign-triggers` | boolean | `false` | Com `--against-db`: inclui os drops que o push faria com essas flags (senão viram blockers `FOREIGN_*`). |

Arquivos removidos são reportados para policies, triggers e RPCs (um `.sql` sobrando nessas pastas). As pastas de migrations e do SDK nunca reportam remoções.

Sem `--against-db`, o `diff` compara o schema com os **arquivos** gerados, não com o banco. Quando há uma URL de banco configurada, o resultado traz um `hint` apontando para o `--against-db`.

### Plano contra o banco (`--against-db`) {#live-plan-against-db}

O `diff --against-db` mostra o que o `push` mudaria de fato no banco. Funciona por ensaio:

1. Gera o SQL do schema atual em memória (o que `generate` + `push` aplicariam) e conecta (`DB_URL_MISSING`, `PG_DRIVER_MISSING`, `DB_CONNECTION_FAILED`).
2. Pega o advisory lock do push sem esperar: se um push estiver rodando, `PUSH_LOCKED`.
3. `BEGIN` e um snapshot do catálogo de tudo que o schema gerencia: tabelas, RLS ligado/forçado, colunas (tipo via `format_type`, nulabilidade, default via `pg_get_expr`), constraints, índices, policies (comando, permissive, roles, `USING`/`WITH CHECK`), triggers (momento, eventos, nível, `WHEN`, função), as funções que o SQL define ou que os triggers chamam (argumentos, retorno, linguagem, volatilidade, security definer, `proconfig`, hash do corpo, `pg_get_functiondef`) e os grants dessas tabelas e funções.
4. Roda o caminho de código do push na transação: os mesmos drops de policies/triggers estranhos (só com as flags `--replace-*`), as mesmas regras de pular/reaplicar, os mesmos arquivos na mesma ordem.
5. Tira o snapshot de novo, `ROLLBACK`, libera o lock. Nada persiste: nenhum objeto, nenhuma linha em `accessnexus_migrations`.

O resultado lista `changes` (`kind`, `object`, `change`, `before`, `after`, `fields`) e `riskyChanges`: mudança de volatilidade/config/security de função, roles de policy ampliadas (por exemplo `authenticated` → `public`), policies, triggers, funções, tabelas ou colunas removidas, default de coluna removido, mudança de tipo, `NOT NULL` relaxado, RLS desligado ou sem FORCE, e grants. Os grants são julgados pelo acesso **efetivo** (`has_function_privilege` / `has_table_privilege` para `anon` e `authenticated`, mais a entrada `PUBLIC` da ACL), não pela forma literal da ACL: `grant_widened` quando um deles ganha um privilégio num objeto que já existia, `grant_narrowed` quando perde (`PUBLIC` perdendo um privilégio que `anon` e `authenticated` mantêm, como no `REVOKE ... FROM PUBLIC` mais grants diretos de uma RPC definer, não é sinalizado). Uma mudança de grant traz `notes` com o caminho de acesso por role, ex. `anon EXECUTE: via PUBLIC → direct grant (no change in access)`; `before`/`after` mantêm a ACL literal (`privileges`) ao lado de `effective`. Com `--replace-foreign-triggers`, `keptTriggerFunctions` lista as funções dos triggers removidos (nunca removidas) e o que ainda depende delas. As recusas em que o push real pararia (`FOREIGN_POLICIES`, `FOREIGN_TRIGGERS`, `DESTRUCTIVE_MIGRATION`, `PUSH_ROLE_NO_BYPASSRLS`, `NOT_NULL_ON_NON_EMPTY_TABLE`) ficam em `blockers`, cada uma com `details` opcional. Uma migration pendente que adiciona uma coluna `NOT NULL` sem default a uma tabela com linhas é reportada antes de o Postgres falhar: blocker `NOT_NULL_ON_NON_EMPTY_TABLE` com `details: { table, column, rows }`. Tornar uma coluna existente `NOT NULL` aparece como a mudança de risco `column_nullability_tightened`; uma função cujo tipo de retorno muda aparece como `function_result_changed` (quem lê o formato antigo quebra). Um índice renomeado no lugar (mesma definição, nome novo: o que o `ALTER INDEX ... RENAME` de uma migration faz) é uma única mudança `renamed`, com `before.name` / `after.name`, e não uma remoção mais uma adição; o `summary` a conta em `renamed`. Uma migration que o `generate` ainda não gravou aparece como `<pending>__changes.sql`. Se o Postgres rejeitaria um arquivo, o comando sai com `1` e `PUSH_WOULD_FAIL`, com `failed` (`file`, `message`, `sqlState`, `line`, `statement`: o statement que o Postgres rejeitou, com a linha 1-based no arquivo; quando o Postgres não informa a posição, o ensaio reexecuta o arquivo statement a statement para achá-lo). O resultado então traz o plano **parcial**: `wouldApply` lista os arquivos aplicados antes da falha e `changes` as mudanças de catálogo até ela. Nada foi persistido.

```bash
npx accessnexus diff --against-db --json
npx accessnexus diff --against-db --check     # CI: sai com 1 quando o push mudaria o banco
```

## push

Aplica o SQL gerado no banco.

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--url <db-url>` | string | veja [URL do banco](#database-url) | Connection string do Postgres. Alias: `--db-url` (a flag que o `init` usa); passar as duas com valores diferentes gera `INVALID_FLAG_VALUE`. |
| `--adapter <name>` | string | nenhum | Adapter a usar quando `config.adapters` lista vários. |
| `--target <name>` | string | nenhum | Entrada de `config.targets`. |
| `--dry-run` | boolean | `false` | Lista os arquivos e os statements destrutivos. Com uma URL de banco, também ensaia o push dos arquivos em disco numa transação desfeita ([plano contra o banco](#live-plan-against-db), em `livePlan`) e lista policies e triggers estranhos (`foreignPolicies`, `foreignTriggers`, `wouldRefuse`). `preflightStatus` é `passed`, `blocked` ou `not_verified`; sem URL, ou quando o ensaio não consegue rodar (`preflightError` diz por quê), ele é `not_verified`, o plano e as listas são `null` e `wouldRefuse` é `true`. Nada persiste. |
| `--output <dir>` | string | `./generated` | Lê o SQL das pastas dentro de `<dir>`. |
| `--prefix <name>` | string | `accessnexus` | Prefixo dos nomes de policies (usado na verificação de defasagem). |
| `--schema <path>` | string | `config.schema` ou `./accessnexus.schema.ts` | Arquivo de schema (usado na verificação de defasagem). |
| `--allow-destructive` | boolean | `false` | Aplica migrations pendentes que removem tabelas/colunas, removem tipos, fazem truncate ou mudam tipos de coluna. |
| `--replace-foreign-policies` | boolean | `false` | Remove as policies de RLS das tabelas gerenciadas que o AccessNexus não gerou, dentro da transação do push (veja a etapa 7). |
| `--replace-foreign-triggers` | boolean | `false` | Remove os triggers das tabelas gerenciadas que o AccessNexus não gerou, dentro da transação do push (sem a flag: `FOREIGN_TRIGGERS`). |
| `--seed` | boolean | `false` | Roda também o seed depois do push. |
| `--allow-remote-seed` | boolean | `false` | Com `--seed`: permite rodar seed num banco Supabase hospedado. |

Etapas, em ordem:

1. Coleta os arquivos `.sql` (recursivamente, ordenados por caminho) das pastas migrations, policies, triggers e rpcs. Nenhum: `NOTHING_TO_PUSH`.
2. Sem `--dry-run`: exige uma URL de banco (`DB_URL_MISSING`) e o driver `pg` (`PG_DRIVER_MISSING`).
3. Regera o SQL em memória e compara com os arquivos: qualquer diferença gera `GENERATED_OUT_OF_DATE` (também com `--dry-run`).
4. O `--dry-run` para aqui (depois do ensaio do [plano contra o banco](#live-plan-against-db), quando há URL de banco).
5. Conecta (`DB_CONNECTION_FAILED`). Se algum arquivo contém `SECURITY DEFINER`, a role precisa ignorar o RLS (`PUSH_ROLE_NO_BYPASSRLS`).
6. Obtém um advisory lock (espera, com um aviso, se outro push estiver com ele) e abre (`BEGIN`) uma única transação para tudo o que vem abaixo. Cria `public.accessnexus_migrations` (RLS habilitado e forçado), se não existir.
7. Lê `pg_policies` de cada tabela que o schema gerencia. Uma policy cujo nome não é um dos que o AccessNexus gera (`<prefix>_<table>_<op>`) é estranha: o Postgres combina policies permissivas com OR, então ela continuaria concedendo acesso ao lado das geradas. Sem `--replace-foreign-policies`: `FOREIGN_POLICIES` (a mensagem e `foreignPolicies` listam tabela + policy), nada é aplicado. Com a flag: elas são removidas (`droppedPolicies`) dentro da transação.
8. Se uma migration ainda não aplicada contém um statement destrutivo e `--allow-destructive` não foi passado: `DESTRUCTIVE_MIGRATION`, nada é aplicado.
9. Aplica os arquivos na ordem migrations, rpcs, policies, triggers (RPCs primeiro, para que policies e triggers possam chamá-las), registrando cada um em `accessnexus_migrations`. Checksum: SHA-256 do SQL sem a linha `-- Generated at:`.
   - inalterado e já aplicado: pulado (`already_applied`);
   - uma migration aplicada cujo conteúdo mudou: `MIGRATION_DRIFT`;
   - um arquivo de policy, trigger ou RPC alterado: reaplicado;
   - erro de SQL: `PUSH_FAILED` (`failed` indica o arquivo).
10. `COMMIT`. Qualquer erro antes disso desfaz o push inteiro: não sobra nenhuma migration, policy, trigger, RPC, registro de controle nem remoção de policy desse push (`applied` é `[]`, `rolledBack` lista os arquivos que tinham rodado). O advisory lock é liberado nos dois casos.
11. Com `--seed`: roda o seed (veja `seed`). Arquivo de seed ausente gera `SEED_NOT_FOUND`; um seed que falha mantém o push e reporta o error code do seed.

SSL: forçado (sem verificar o certificado) quando a URL tem `sslmode=require|verify-ca|verify-full`, ou o host contém `supabase.co` / `supabase.in`, a menos que a URL tenha `sslmode=disable`.

::: warning
O `push` é o único comando que altera o banco. Veja a prévia com `--dry-run`. O Postgres não deixa usar, na mesma transação, um valor de enum adicionado por `ALTER TYPE ... ADD VALUE`: se um push adiciona um valor de enum e também o usa (num default, numa policy ou numa RPC), faça o push da mudança do enum primeiro e depois o resto. O `--allow-destructive` apaga dados; use só quando a perda for intencional e houver backup. Um rename se faz no schema, não como remover + adicionar.
:::

## seed

Gera o SQL de seed a partir do arquivo de seed e o executa numa única transação.

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--url <db-url>` | string | veja [URL do banco](#database-url) | Connection string do Postgres. Alias: `--db-url` (a flag que o `init` usa); passar as duas com valores diferentes gera `INVALID_FLAG_VALUE`. |
| `--adapter <name>` | string | nenhum | Adapter a usar quando há vários configurados. |
| `--target <name>` | string | nenhum | Entrada de `config.targets`. |
| `--dry-run` | boolean | `false` | Imprime o SQL; não conecta. |
| `--schema <path>` | string | `config.schema` ou `./accessnexus.schema.ts` | Arquivo de schema. |
| `--prefix <name>` | string | `accessnexus` | Prefixo dos nomes de policies. |
| `--seed <path>` | string | `config.seed` ou `./accessnexus.seed.ts` | Arquivo de seed. |
| `--allow-remote-seed` | boolean | `false` | Permite rodar seed num banco Supabase hospedado (`*.supabase.co`, `*.supabase.com`, `*.supabase.in`). |

Erros: `SEED_NOT_FOUND`, `SEED_EMPTY` (o export não tem tabelas), `SEED_REMOTE_BLOCKED`, `SEED_FAILED` (com rollback). Formato do seed: [defineSeed](/pt/api/seed-config#defineseed).

::: warning
Seeds fazem upsert de linhas e podem criar contas em `auth.users`. Rode só em bancos locais ou descartáveis.
:::

## migration

Dois subcomandos para arquivos de migration. O subcomando é obrigatório (senão `UNKNOWN_COMMAND`).

### migration discard {#migration-discard}

Descarta a migration **mais nova** quando o banco nunca a aplicou e restaura o snapshot para o estado anterior a ela. Não regenera: mude o schema e rode `generate`. O `migration amend` faz as duas coisas (descarta e depois roda o `generate`). Use-os para substituir uma migration pendente (por exemplo, uma coluna `NOT NULL` que deveria ser nullable) em vez de editá-la: migrations aplicadas e pendentes são imutáveis, e editar uma é `MIGRATION_DRIFT`.

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--url <db-url>` / `--adapter <name>` / `--target <name>` | string | veja [URL do banco](#database-url) | Banco usado para checar que a migration nunca foi aplicada (`accessnexus_migrations`). Alias de `--url`: `--db-url`. |
| `--force` | boolean | `false` | Descarta sem checar um banco (nenhuma URL configurada): você garante que nenhum ambiente a aplicou. |
| `--last` | boolean | `false` | Descarta a migration mais nova (o padrão e único modo). |
| `--schema <path>` / `--output <dir>` / `--prefix <name>` / `--sql-only` / `--sdk-only` | | como no `generate` | Usadas pelo `migration amend` para regenerar. |

O snapshot (`.snapshot.json`) guarda um `history` dos estados anteriores, e é assim que o estado anterior é restaurado. Erros:

- `NO_MIGRATION_TO_DISCARD`: ainda não há snapshot de migration; rode `generate` antes.
- `MIGRATION_ALREADY_APPLIED`: o banco a aplicou; gere uma nova migration `__changes`.
- `MIGRATION_DISCARD_NEEDS_DB`: sem URL de banco; passe `--url` / `--target`, ou `--force`.
- `MIGRATION_HISTORY_MISSING`: o snapshot foi gravado por uma versão anterior à 0.4.1 e não tem histórico. Nada é apagado.

```bash
npx accessnexus migration discard --json
npx accessnexus migration discard --target staging
npx accessnexus migration amend --target staging --json   # descarta + generate
```

O resultado JSON tem `discarded` (o arquivo da migration), `restoredTo` (a migration anterior, ou `null` quando o snapshot foi removido e o próximo `generate` grava um novo `__init`), `checkedDatabase` (URL com a senha ocultada, ou `null` com `--force`) `refreshed` / `stale` (no `discard`: os arquivos derivados de SDK e SQL que ele reescreveu porque o schema já bate com o estado restaurado, ou os que mudaram junto com a migration descartada e ainda a carregam — reverta o schema e rode `generate`) e `regenerated`: `null` no `discard`; no `amend`, a migration que o `generate` gravou (`null` quando o schema bate com o estado restaurado). O `amend` também devolve `generate` (o resultado completo do `generate`).

### migration data {#migration-data}

```bash
npx accessnexus migration data <name>
```

Cria `<migrations>/data/<timestamp UTC>__<name>.sql`: uma migration de dados que **você** escreve, por exemplo um `UPDATE` de backfill. `<name>` é snake_case minúsculo (senão `INVALID_FLAG_VALUE`) e obrigatório (`MISSING_ARGUMENT`). O `push` a aplica uma vez, em ordem de timestamp junto com as migrations de schema (entre a migration gerada antes dela e a seguinte), dentro da transação do push, e a registra em `accessnexus_migrations`; depois disso ela é imutável. Roda como o usuário do push, então o RLS é ignorado. O resultado JSON é `{ created: <arquivo> }`.

Uso típico: adicionar a coluna como nullable, fazer o backfill aqui e torná-la obrigatória numa migration posterior. Passo a passo: [Coluna obrigatória numa tabela com dados](/pt/guide/cookbook#required-column-on-a-table-with-data).

## test-db

```bash
npx accessnexus test-db up [--push]
npx accessnexus test-db down
```

O `up` sobe um `supabase/postgres` local descartável no Docker, preparado para testes de RLS: `auth.uid()` / `auth.jwt()` no estilo GoTrue lendo `request.jwt.claims`, `auth.users.email_confirmed_at`, um login `authenticator` e `realtime.messages`. Imprime a URL de conexão (`postgres://postgres:postgres@127.0.0.1:<porta>/postgres`). O `down` remove o container. O container serve só para testes; nunca aponte testes para um projeto hospedado. Como escrever os testes: [Testando RLS](/pt/guide/testing).

| Flag | Tipo | Padrão | Descrição |
| --- | --- | --- | --- |
| `--port <port>` | string | `55433` | Porta do host. |
| `--name <name>` | string | `accessnexus-test-db` | Nome do container. |
| `--image <image>` | string | `ghcr.io/supabase/postgres:15.19.0.007` | Imagem Docker. |
| `--push` | boolean | `false` | Com `up`: roda também o `push` no banco novo. |
| `--schema <path>` / `--output <dir>` | string | como no `push` | Usadas pelo `--push`. |

Erros: `DOCKER_NOT_FOUND` (o comando `docker` não existe), `TEST_DB_START_FAILED` (o `docker run` falhou, o banco não ficou pronto em 2 minutos, ou a preparação falhou; veja `docker logs <name>`). O resultado JSON do `up` é `{ action, container, url, image, push }` (`push` é o resultado do push, ou `null`); o do `down`, `{ action, container, removed }`.

## audit

```bash
npx accessnexus audit [--project-ref <ref> | --db-url <url> | --project-url <url> --i-own-this] [--out <file>]
```

Auditoria de acesso somente leitura de um banco Supabase no ar. Não precisa de `accessnexus.schema.ts`. Imprime a matriz de acesso (o que `anon` e `authenticated` leem e escrevem em cada tabela) e os buracos encontrados. Nenhuma linha de dado é lida e nada é escrito: só consultas de catálogo. Também checa funções `SECURITY DEFINER` que a API pode chamar, colunas de papel / plano que o usuário pode gravar e as policies do Storage ([guia](/pt/guide/audit#functions-that-bypass-rls)).

| Flag | Tipo | Descrição |
| --- | --- | --- |
| `--project-ref <ref>` | string | Modo A: lê pelo endpoint somente leitura da Management API com `SUPABASE_ACCESS_TOKEN` (token pessoal com escopo). Sem senha do banco. O endpoint é beta. Com token, fallback de ambiente: `SUPABASE_PROJECT_REF`. |
| `--db-url <url>` / `--url` | string | Modo B: URL do Postgres, lida em transação somente leitura. Use um role somente leitura. Fallback: `ACCESSNEXUS_DB_URL`, `SUPABASE_DB_URL`, `DATABASE_URL`. |
| `--project-url <url>` | string | Modo C (black-box): a URL pública do projeto (`https://<ref>.supabase.co`, não a URL do Postgres). Verifica o que um visitante anônimo consegue ler pela API. |
| `--i-own-this` | boolean | Modo C: confirma que o projeto é seu. Obrigatório (`AUDIT_OWNERSHIP_REQUIRED`). |
| `--anon-key <key>` | string | Modo C: chave anon/publishable. Prefira `ACCESSNEXUS_ANON_KEY`. Chaves service-role são recusadas (`AUDIT_ANON_KEY_INVALID`) e a chave nunca é impressa. |
| `--tables <a,b>` | string | Modo C: verifica estas tabelas quando o anon não consegue ler a raiz OpenAPI (`AUDIT_BLACKBOX_NO_SCHEMA`). |
| `--rate <n>` / `--max-requests <n>` / `--request-timeout <ms>` | string | Limites do modo C: requisições por segundo (padrão 5, máx. 20), teto de requisições (padrão 300), timeout por requisição (padrão 10000). |
| `--out <file>` | string | Também grava um snapshot de acesso versionado (ordem estável, sem timestamp, sem dados de linhas, sem detalhes de conexão), mesmo quando o audit sai com `1`. O JSON ganha `snapshot: { path, formatVersion }`. |
| `--include-system-schemas` | boolean | Também audita os schemas gerenciados pelo Supabase (`auth`, `storage`, `realtime`, `extensions`, `graphql`, `vault`, `cron`, `supabase_*`, ...). Por padrão ficam de fora; o JSON lista os excluídos em `schemas.excluded`. |
| `--allow-widening` | boolean | Com `audit diff`: relata a ampliação mas sai com `0`. |

As flags vencem o ambiente; passar as duas é `INVALID_FLAG_VALUE`. Sem flags, usa o modo A quando `SUPABASE_ACCESS_TOKEN` e um project ref existem, senão o modo B pelas variáveis de URL, senão `AUDIT_SOURCE_MISSING`. O token e a connection string não saem da sua máquina, exceto o token para `api.supabase.com` ou a conexão com o seu banco.

Os escopos são `none`, `own`, `tenant`, `filtered` (linhas que passam por um filtro de coluna como `status = 'published'`; para `anon` vira o achado `ANON_READ_FILTERED`, `medium`), `all` e `unclassified`. `FORCE_RLS_MISSING` é `info` (informativo, não é exposição da API). Um achado pode trazer `note` (na saída em texto, uma linha `note:`) com um aviso a ler antes de aplicar `remediation`: em `FORCE_RLS_MISSING`, o FORCE também submete o dono da tabela ao RLS, então verifique funções SECURITY DEFINER, triggers e views do dono que leem a tabela, e teste antes numa cópia ou staging; em `GRANTS_WITHOUT_POLICIES`, revogue só se nada além do service role (backend) precisar dos grants. A saída em texto agrupa um achado low/info que se repete em 4+ tabelas numa entrada só (o JSON mantém uma por tabela) e ordena critical, high, medium, review, low, info. Achados `UNCLASSIFIED_POLICY` trazem `expression` (espaços colapsados, até cerca de 300 caracteres), `roles` e, quando a expressão chama funções custom, `functions` e `functionInfo` (`[{ name, found, securityDefiner, usesAuthUid, definition }]`, de uma consulta somente leitura ao `pg_proc` por essas funções, no máximo 50, corpo cortado em cerca de 300 caracteres; só contexto, a policy continua `unclassified`); isso nunca sai da máquina, não vai para snapshots `--out`, e a telemetria envia só ids e contagens. `col = (SELECT x FROM users WHERE users.auth_id = auth.uid())` conta como `own` (tabela com cara de membership é `tenant`). Os escopos são heurísticos. Uma expressão de policy que a auditoria não consegue classificar aparece como `unclassified` e como achado `review`: nunca é reportada como segura.

Sai com `0` sem achado crítico e `1` em qualquer exposição crítica (`AUDIT_CRITICAL_FINDINGS`; o `--json` ainda traz o relatório completo). O resultado JSON tem `source`, `precision`, `schemas`, `summary`, `matrix`, `findings`, `coverage` (`checked` / `notChecked`: o que esta execução não olhou) e um bloco `remediation` para agentes de código (`init --db-url`, editar o schema, `generate`, `push`, auditar de novo).

### Modo C: black-box

`--project-url https://<ref>.supabase.co --i-own-this` verifica o que um visitante anônimo consegue ler pela API pública. Lista as tabelas a partir da raiz OpenAPI e envia um `HEAD ...?select=*&limit=0` com `Prefer: count=exact` por tabela, então nenhum valor de linha é recebido: só a contagem de linhas e os nomes das colunas são guardados (`blackbox.exposed[]: { table, rows, columns }`). Sozinho, é só black-box (`source: { mode: 'blackbox', host }`). Junto com `--db-url` ou `--project-ref`, é incorporado àquela auditoria. Uma tabela só vira achado `EXPOSED_TO_VISITOR` quando o visitante vê linhas (`high`; `medium` se a contagem é desconhecida). HTTP 200 com contagem 0 não é achado (RLS filtrando tudo, ou tabela vazia: a célula anon da matriz diz "none visible (0 rows; table may be empty)", nunca "seguro"); 401/403/404 significam negado. Cada sondagem aparece em `blackbox.tables[]: { table, status, rows }` e preenche a coluna anon da matriz (`anonProbe`). Snapshots de `--out` continuam só de catálogo. Outros códigos: `AUDIT_ANON_KEY_MISSING`, `AUDIT_BLACKBOX_UNREACHABLE`, `AUDIT_BLACKBOX_TIMEOUT`, `AUDIT_BLACKBOX_BAD_RESPONSE`. Flags de black-box sem `--project-url` dão `INVALID_FLAG_VALUE`.

### audit diff

```bash
npx accessnexus audit diff <base.json> <head.json> [--allow-widening]
```

Compara dois snapshots de `audit --out` offline (sem banco): por tabela, role e leitura/escrita, escopos que ampliaram ou reduziram, tabelas adicionadas ou removidas, RLS desligado e achados novos ou resolvidos. Sai com `1` (`AUDIT_ACCESS_WIDENED`, o relatório continua no JSON) quando o acesso foi ampliado, o RLS foi desligado, uma tabela nova ficou exposta (`all` ou `unclassified`) ou surgiu um achado crítico novo. Com `--allow-widening` sai com `0` e o JSON traz `failed: false` (`widened` e `newCritical` continuam sendo reportados). `AUDIT_SNAPSHOT_INVALID` indica uma entrada ilegível ou que não é um snapshot de um `formatVersion` suportado; falta de argumento é `MISSING_ARGUMENT`. O repositório traz uma [GitHub Action](/pt/guide/audit#github-action) que roda isso em pull requests.

Erros: `AUDIT_SOURCE_MISSING`, `AUDIT_CRITICAL_FINDINGS`, `AUDIT_QUERY_FAILED`, `AUDIT_API_*`, `AUDIT_OUT_WRITE_FAILED`, `AUDIT_OWNERSHIP_REQUIRED`, `AUDIT_ANON_KEY_*`, `AUDIT_BLACKBOX_*`, `AUDIT_ACCESS_WIDENED`, `AUDIT_SNAPSHOT_INVALID`. Veja [Erros](/pt/api/errors).

## telemetry

```bash
npx accessnexus telemetry on | off | status
```

Medição anônima opt-in do `audit`. Desligada por padrão, nunca ligada em CI ou execuções não interativas sem você ligar, e `DO_NOT_TRACK=1` sempre a desativa. O estado fica no diretório de config do usuário (`ACCESSNEXUS_CONFIG_DIR`, senão `$XDG_CONFIG_HOME/accessnexus`, senão `~/.config/accessnexus`). `ACCESSNEXUS_TELEMETRY=1|0` sobrescreve.

Um evento contém um id de instalação aleatório, a versão da CLI, o comando (`audit`, ou `init` logo após um audit), o modo (A, B, C), contagem de achados por tipo e se o `init` rodou depois do `audit`. Nunca caminhos, URLs, nomes de tabelas, tokens ou dados de linhas. Nada é enviado sem opt-in (`telemetry on` ou `ACCESSNEXUS_TELEMETRY=1`; `DO_NOT_TRACK` sempre vence). Com o opt-in, os eventos vão para o endpoint padrão do AccessNexus; `ACCESSNEXUS_TELEMETRY_URL` o substitui, e valor vazio ou `off` desativa o envio por completo. `status` mostra o estado, qual endpoint está em uso (padrão, personalizado ou desativado, nunca a URL) e o formato exato do payload.

Erros: `TELEMETRY_STATE_WRITE_FAILED`, `MISSING_ARGUMENT`, `UNKNOWN_COMMAND`.

## Aviso de atualização {#update-notice}

Todo comando avisa quando existe uma versão mais nova. Ele nunca instala nada e nunca muda o exit code.

- **No terminal:** um aviso curto depois do comando, uma vez por dia por versão. Correção de segurança aparece sempre.
- **Para agentes de código:** os resultados `--json` trazem `updateAvailable`, com a versão, se ela corrige um problema de segurança e o comando para o gerenciador de pacotes do projeto. Sem `--json`, o aviso vai para o stderr. As instruções que o `init` escreve mandam o agente pedir o seu ok antes de atualizar.

```json
"updateAvailable": {
  "current": "1.2.0", "latest": "1.3.0", "security": false,
  "command": "pnpm add -D accessnexus@latest",
  "changelog": "https://accessnexus.github.io/accessnexus/changelog",
  "message": "..."
}
```

A checagem pergunta a última versão ao registro do npm (ou ao `npm_config_registry`) no máximo uma vez por dia e não envia nada sobre você ou o projeto. A resposta fica em cache ao lado do estado da telemetria. Use `ACCESSNEXUS_NO_UPDATE_CHECK=1` para desligar; `NO_UPDATE_NOTIFIER=1`, `DO_NOT_TRACK=1` e `CI` também desligam.

## help e version {#help-and-version}

| Invocação | Saída |
| --- | --- |
| `accessnexus`, `accessnexus help`, `--help`, `-h` | visão geral |
| `accessnexus help <command>`, `accessnexus <command> --help` | flags e exemplos do comando |
| `accessnexus version`, `--version`, `-v` | string da versão |

Todos aceitam `--json`.

## URL do banco {#database-url}

`push`, `seed`, `diff --against-db`, `validate --against-db` e `migration discard` usam o primeiro valor não vazio entre:

1. `--url` (ou o alias `--db-url`)
2. a variável de ambiente indicada por `adapterOptions.dbUrlEnv` do target ou adapter selecionado (ou `adapterOptions.datasource.url.env`)
3. `ACCESSNEXUS_DB_URL`
4. `SUPABASE_DB_URL`
5. `DATABASE_URL`

No Supabase, use a connection string do "Session pooler" (Dashboard, Connect), com a role `postgres`. As senhas são ocultadas nas mensagens.

## Variáveis de ambiente {#environment-variables}

| Variável | Usada por | Descrição |
| --- | --- | --- |
| `ACCESSNEXUS_DB_URL` | `push`, `seed`, `init` | URL do banco (depois de `--url` e `dbUrlEnv`). |
| `SUPABASE_DB_URL` | `push`, `seed`, `init` | Fallback da URL do banco. |
| `DATABASE_URL` | `push`, `seed`, `init` | Fallback da URL do banco. |
| `<dbUrlEnv>` | `push`, `seed` | Qualquer nome configurado em `adapterOptions.dbUrlEnv`. |
| `ACCESSNEXUS_DB_CONNECT_TIMEOUT` | `push`, `seed`, `init --db-url` | Timeout de conexão em segundos (número positivo). Padrão `10`. |
| `ACCESSNEXUS_SEED_PASSWORD` | `seed`, `push --seed` | Senha das linhas de `auth.users` que o seed provisiona. Padrão: aleatória por usuário. |
| `DEBUG` | todos | `accessnexus`, `accessnexus*` ou `*` (separados por vírgula ou espaço) ativa o `--verbose`. |
| `NO_COLOR` | todos | Qualquer valor não vazio desliga as cores. |
| `FORCE_COLOR` | todos | Qualquer valor diferente de `0` liga as cores quando o stdout não é um TTY. Ignorada com `--json`. |
| `NEXT_PUBLIC_SUPABASE_URL`, `VITE_SUPABASE_URL`, `REACT_APP_SUPABASE_URL`, `SUPABASE_URL` | `init` | URL do projeto para a introspecção via REST, lida de `.env`, `.env.local`, `.env.development`, `.env.development.local`. |
| `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SERVICE_ROLE`, `SUPABASE_SECRET_KEY`, `SUPABASE_SERVICE_KEY`, `SERVICE_ROLE_KEY` | `init` | Service key para a introspecção via REST (qualquer valor que comece com `sb_secret_` tem preferência). |

As cores ficam desligadas quando o stdout não é um TTY, com `NO_COLOR` e sempre com `--json`.

## Exit codes {#exit-codes}

| Código | Significado |
| --- | --- |
| `0` | Sucesso. |
| `1` | Erro corrigível pelo usuário: flag inválida, arquivo ausente, erro no schema, URL do banco ausente, banco inacessível, SQL rejeitado, saída desatualizada, migration destrutiva sem `--allow-destructive`, seed com falha, Docker ausente no `test-db`, exposição crítica achada pelo `audit`, teste de acesso reprovado ou indeciso no `simulate`. Leia o `error.hint`. |
| `2` | Erro interno (`INTERNAL_ERROR`): um bug do AccessNexus. Rode de novo com `--verbose` e reporte o stack trace. |

Error codes: [Erros](/pt/api/errors).

## Saída JSON {#json-output}

Com `--json`, o stdout traz exatamente um objeto JSON (formatado). Todo objeto tem `ok`, `command` e `version`. Em caso de falha, ele também tem `error` e mantém os campos de resultado parcial carregados pelo erro (`issues`, `applied`, `stale`, ...). Sem `--json`, os erros vão para o stderr como mensagem, hint `Fix:` e (com `--verbose`) stack.

```ts
interface SchemaIssue {
  severity: 'error' | 'warning';
  code: string;        // e.g. 'UNKNOWN_COLUMN'
  path: string;        // e.g. 'posts.policies.update'
  message: string;
  hint?: string;
}

interface ErrorResult {
  ok: false;
  command: string;     // the command as typed (also for UNKNOWN_COMMAND)
  version: string;
  error: { code: string; message: string; hint?: string; stack?: string /* --verbose */ };
  // SCHEMA_VALIDATION_FAILED adds: schemaPath, issues (errors and warnings), summary { errors, warnings }
  //   (validate also adds mode, tables, rpcs, channels, functions)
  [partial: string]: unknown;
}

interface DestructiveStatement {
  file: string;        // migration file, relative to cwd
  line: number;        // 1-based
  kind: 'drop_table' | 'drop_column' | 'alter_column_type' | 'drop_type' | 'truncate';
  sql: string;
}

interface ValidateResult {
  ok: true; command: 'validate'; version: string;
  schemaPath: string;
  mode: 'manual' | 'database';
  tables: Array<{
    name: string;
    columns: number;
    primaryKey: string | null;
    rls: boolean;
    policies: string[];                                   // operations with a rule
    triggers: Array<{ kind: string; name: string | null }>;
    realtime: boolean | null;                             // null: the table leaves the publication unmanaged
  }>;
  rpcs: string[];
  channels: string[];                                     // defineSchema(..., { channels })
  functions: string[];                                    // defineSchema(..., { functions })
  issues: SchemaIssue[];                                  // warnings only; with --against-db a rejection is SQL_REJECTED
  summary: { errors: number; warnings: number };
}

interface GenerateResult {
  ok: true; command: 'generate'; version: string;
  schemaPath: string;
  mode: 'manual' | 'database';
  files: Array<{
    path: string;
    category: 'migrations' | 'policies' | 'triggers' | 'rpcs' | 'sdk' | 'functions';
    status: 'created' | 'updated' | 'unchanged';
  }>;
  destructive: DestructiveStatement[];                    // in migrations written by this run
  summary: { created: number; updated: number; unchanged: number; files: number; tables: number };
  warnings: SchemaIssue[];                                // includes NOT_NULL_COLUMN_ADDED
}

interface DiffResult {
  ok: boolean;          // false only with --check and pending changes (GENERATED_OUT_OF_DATE)
  command: 'diff'; version: string;
  schemaPath: string;
  changed: boolean;
  destructive: DestructiveStatement[];                    // in migrations generate would write
  summary: { added: number; modified: number; removed: number; renamed: number };
  changes: Array<{ path: string; status: 'added' | 'modified' | 'removed'; diff: string }>;
  warnings: SchemaIssue[];                                // includes NOT_NULL_COLUMN_ADDED
  hint?: string;        // set when a database URL is configured: points to diff --against-db
}

// diff --against-db: the live plan (PlanChange, RiskyChange and LivePlan are spelled out in llms/json.md)
interface DiffAgainstDbResult extends LivePlan {
  ok: boolean;          // false with --check and changes (LIVE_DB_CHANGES) or when the push would fail (PUSH_WOULD_FAIL)
  command: 'diff'; version: string;
  schemaPath: string;
  againstDb: true;
  adapter: string; target: string | null;
  generatedUpToDate: boolean;                             // false: planned from the schema, run generate before push
  warnings: SchemaIssue[];
}

interface LivePlan {
  database: string;                                       // redacted URL
  wouldApply: string[];                                   // files push would execute (with `failed`: those applied before the failure)
  skipped: Array<{ path: string; reason: 'already_applied' | 'checksum_normalized' }>;
  droppedPolicies: ForeignPolicy[]; droppedTriggers: ForeignTrigger[]; // only with the --replace-* flags
  keptTriggerFunctions: Array<{ function: string; dependents: string[]; orphaned: boolean }>; // functions of dropped triggers (kept)
  foreignPolicies: ForeignPolicy[]; foreignTriggers: ForeignTrigger[];
  blockers: Array<{ code: string; message: string; hint?: string; details?: Record<string, unknown> }>; // refusals the real push stops at
  // (NOT_NULL_ON_NON_EMPTY_TABLE has details { table, column, rows })
  failed: null | {                                        // push would fail; wouldApply and changes then hold the partial plan up to it
    file: string | null; code: string; message: string; sqlState: string | null;
    line: number | null; statement: string | null;        // the statement Postgres rejected (1-based line in the file)
  };
  changed: boolean;
  summary: { added: number; modified: number; removed: number; renamed: number };
  changes: Array<{
    kind: 'table' | 'column' | 'constraint' | 'index' | 'rls' | 'policy' | 'trigger' | 'function' | 'grant';
    object: string;                                       // e.g. 'public.notes.accessnexus_notes_select', 'public.fn(uuid)'
    change: 'added' | 'removed' | 'modified' | 'renamed'; // renamed: an index under a new name (before.name → after.name)
    before?: Record<string, unknown>; after?: Record<string, unknown>;
    fields?: string[];                                    // modified: properties that differ
    notes?: string[];                                     // grants: access path per role, e.g. 'anon EXECUTE: via PUBLIC → direct grant (no change in access)'
  }>;
  riskyChanges: Array<{ code: string; kind: string; object: string; message: string }>; // code includes column_nullability_tightened (existing nulls fail), function_result_changed
  persisted: false;
}

interface PushResult {
  ok: true; command: 'push'; version: string;
  dryRun: boolean;
  adapter: string;
  target: string | null;
  plan: Array<{ category: 'migrations' | 'policies' | 'triggers' | 'rpcs'; files: string[] }>;
  destructive?: DestructiveStatement[];                   // --dry-run only: all migration files
  foreignPolicies?: ForeignPolicy[] | null;               // --dry-run only: null = no database URL, not checked
  preflightStatus?: 'passed' | 'blocked' | 'not_verified'; // --dry-run: not_verified = no database URL, or the rehearsal could not run (see preflightError)
  preflightError?: { code: string; message: string; hint?: string } | null; // --dry-run: why the rehearsal could not run, e.g. DB_CONNECTION_FAILED, PUSH_LOCKED
  wouldRefuse?: boolean; // --dry-run: preflightStatus !== 'passed' (blocked: foreign policies/triggers without their --replace-* flag, or livePlan blockers/failed)
  livePlan?: LivePlan | null;                             // --dry-run only: null = no database URL (or unreachable)
  applied: string[];
  droppedPolicies: ForeignPolicy[];                       // dropped by --replace-foreign-policies
  skipped: Array<{ path: string; reason: 'already_applied' | 'checksum_normalized' }>;
  seed:
    | null                                                // no --seed (always null with --dry-run)
    | { path: string; status: 'applied'; authUsers: number; durationMs: number }
    | { path: string; status: 'skipped'; message: string; authUsers: 0 };
}
// push failures keep partial fields:
//   NOTHING_TO_PUSH          dryRun, adapter, target, plan
//   GENERATED_OUT_OF_DATE    dryRun, adapter, target, plan, stale: Array<{ path: string; status: string }>
//   DESTRUCTIVE_MIGRATION    ...plan, applied, skipped, destructive
//   FOREIGN_POLICIES         ...plan, applied: [], skipped, foreignPolicies
//   MIGRATION_DRIFT, PUSH_FAILED   ...plan, applied: [] (rolled back), skipped, rolledBack: string[]; PUSH_FAILED adds failed: string
//   SEED_NOT_FOUND           ...plan, applied, skipped
//   seed failure (any code)  ...plan, applied, skipped, seed: { path, status: 'failed', message }

interface ForeignPolicy {
  schema: string; table: string; policy: string;
  command: string;      // SELECT | INSERT | UPDATE | DELETE | ALL
  permissive: boolean;  // false = RESTRICTIVE
}

interface SeedResult {
  ok: true; command: 'seed'; version: string;
  dryRun: boolean;
  seedPath: string;
  checksum: string;     // SHA-256 of the seed SQL
  rows: number;         // rows in the seed file
  authUsers: number;    // auth.users rows the seed provisions
  applied: boolean;
  sql?: string;         // --dry-run
  durationMs?: number;  // when applied
}

interface SimulateResult {
  ok: boolean;          // false for ACCESS_TESTS_FAILED / ACCESS_TESTS_UNDECIDED (the fields below are still present)
  command: 'simulate'; version: string;
  schemaPath: string;
  accessPath: string;
  summary: { total: number; passed: number; failed: number; undecided: number };
  results: Array<{
    name: string;       // the test's name, or '<as> can|cannot <op> <table>'
    as: string;         // 'anon' or a key of users (an array in `as` gives one result per user)
    op: 'select' | 'insert' | 'update' | 'delete';
    table: string;
    expect: 'allow' | 'deny';
    actual: 'allow' | 'deny' | 'undecided';
    pass: boolean;      // actual === expect
    denial?: 'error' | 'no_rows';  // for deny: error 42501, or zero rows without an error
    reason: string;     // the clause and rule that decided
    trace: string[];    // every clause evaluated and its rule tree, as indented text
    notes: string[];    // caveats, e.g. triggers that are not simulated
  }>;
  untested: string[];   // '<table>.<op>' policies no test exercises
}

interface InitResult {
  ok: true; command: 'init'; version: string;
  status: 'initialized' | 'already_initialized';
  framework?: string;
  schemaSource?: 'template' | 'database' | 'rest';
  sdkPath?: string;
  policyPrefix?: string;
  installed?: string[];
  files: Array<{ path: string; action: 'created' | 'updated' | 'skipped' }>;
  agents: null | { agentsMd: 'created' | 'updated' | 'unchanged'; claudeMd: 'updated' | 'unchanged' | 'absent' };
  nextSteps?: string[];
}

interface HelpResult {
  ok: true; command: 'help'; version: string;
  topic: string | null;
  commands: Array<{
    name: string;
    summary: string;
    examples: string[];
    flags: Array<{ name: string; kind: 'boolean' | 'string'; value?: string; description: string }>;
  }>;
  exitCodes: Record<'0' | '1' | '2', string>;
  docs: string;         // 'node_modules/accessnexus/llms.txt'
}

interface VersionResult { ok: true; command: 'version'; version: string }
```
