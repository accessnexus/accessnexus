# Erros {#errors}

Todos os error codes da CLI e todos os códigos de issue do schema, gerados a partir do código-fonte (códigos de `CliError` em `src/cli/**`, códigos de issue em `src/cli/schema-check.ts`). Passo a passo: [Solução de problemas](/pt/guide/troubleshooting).

Existem dois tipos:

- **Erros da CLI** interrompem o comando. Têm um `code` estável, uma `message` e, geralmente, um `hint`; no modo `--json` ficam em `error`. Exit code `1`, salvo indicação contrária.
- **Issues de schema** são encontradas pelas verificações estáticas que `validate`, `generate`, `diff` e `push` rodam antes de produzir SQL. Cada uma tem `severity`, `code`, `path` (ex.: `posts.policies.update`), `message` e, geralmente, `hint`. Qualquer issue com severidade `error` faz o comando falhar com `SCHEMA_VALIDATION_FAILED` e a lista completa em `issues`.

```ts
interface SchemaIssue {
  severity: 'error' | 'warning';
  code: string;
  path: string;
  message: string;
  hint?: string;
}
```

## Erros da CLI {#cli-errors}

### Uso {#usage}

| Código | Comandos | Significado | Correção |
| --- | --- | --- | --- |
| `UNKNOWN_COMMAND` | qualquer | O primeiro argumento não é um comando. | Use o comando sugerido; `accessnexus help` lista todos. |
| `UNKNOWN_FLAG` | qualquer | A flag não é aceita por este comando. | Use a flag sugerida; `<command> --help` lista todas. |
| `UNEXPECTED_ARGUMENT` | qualquer | Foi passado um argumento posicional; os comandos só aceitam flags. | Prefixe com `--` ou remova. |
| `MISSING_FLAG_VALUE` | qualquer | Uma flag de string está sem valor (fim da entrada, ou o próximo token começa com `--`). | `--flag value` ou `--flag=value`. |
| `INVALID_FLAG_VALUE` | qualquer | Uma flag booleana recebeu um valor (`--json=true`). | Passe a flag sozinha. |
| `INVALID_FLAGS` | `generate`, `diff`, `push`, `seed` | `--sql-only` junto com `--sdk-only`, ou `--target` cujo adapter difere de `--adapter`. | Passe no máximo uma do par; passe só `--target`. |
| `MISSING_ARGUMENT` | `migration data` | A migration de dados não tem nome. | `npx accessnexus migration data <name>`, por exemplo `backfill_task_org`. |

### Config e carregamento de arquivos {#config-and-file-loading}

| Código | Comandos | Significado | Correção |
| --- | --- | --- | --- |
| `CONFIG_NOT_FOUND` | todos exceto `init` | `--config <path>` não existe. | Corrija o caminho ou remova `--config`. |
| `CONFIG_INVALID` | todos exceto `init` | O arquivo de config não exporta um objeto. | `export default defineConfig({ ... })`. |
| `CONFIG_LOAD_FAILED` | todos exceto `init` | A config lançou um erro ao rodar, ou importa um módulo que não foi encontrado. | Corrija o import ou o erro indicado; instale o pacote que falta. |
| `SCHEMA_NOT_FOUND` | `validate`, `generate`, `diff`, `push`, `seed` | Não há arquivo de schema no caminho resolvido. | `accessnexus init --yes`, `--schema <path>` ou `schema` na config. |
| `SCHEMA_NO_DEFAULT_EXPORT` | idem | O arquivo de schema não tem default export. | Termine com `export default defineSchema({ ... })`. |
| `SCHEMA_LOAD_FAILED` | idem | O schema lançou um erro ao rodar, ou importa um módulo que não foi encontrado. | Corrija o import ou o erro indicado. |
| `SCHEMA_INVALID` | idem | Um builder lançou erro: `defineSchema` (identificador inválido, primary key ou coluna de referência desconhecida, referência inválida ou pendente) ou `definePermissions` (role desconhecida, escopo de tenant sem config de tenant, resource desconhecido, `ownerColumn` / `tenantColumn` / `roleColumn` ausente). | Corrija a definição indicada na mensagem. Veja [erros do definePermissions](/pt/api/permissions#errors). |
| `SCHEMA_VALIDATION_FAILED` | idem | As verificações estáticas encontraram pelo menos uma issue com severidade `error`. | Corrija cada item de `issues` no seu `path`, como o `hint` indica. Veja [Issues de schema](#schema-issues). |
| `SEED_LOAD_FAILED` | `seed`, `push --seed` | O arquivo de seed lançou um erro ao rodar, ou importa um módulo que não foi encontrado. | Corrija o import ou o erro indicado. |
| `MODULE_SYNTAX_ERROR` | qualquer um que carregue arquivo | O arquivo de config, schema ou seed não compila; a mensagem traz `file:line:column`. | Corrija o erro de sintaxe ou de TypeScript. |
| `TS_LOADER_MISSING` | qualquer um que carregue arquivo | O esbuild não está disponível e o Node não consegue carregar o arquivo TypeScript nativamente. | Reinstale (`npm install -D accessnexus`) ou use Node.js >= 22.18. |

### Saída gerada {#generated-output}

| Código | Comandos | Significado | Correção |
| --- | --- | --- | --- |
| `GENERATED_OUT_OF_DATE` | `diff --check`, `push` | Os arquivos gerados diferem do que o schema produz. O JSON mantém o diff (`diff`) ou `stale` (`push`). | Revise o `accessnexus diff`, rode `accessnexus generate` e tente de novo. |
| `NOTHING_TO_PUSH` | `push` | Não há arquivos `.sql` nas pastas de saída. | Rode `generate` antes, ou aponte `--output` / a config para a pasta gerada. |

### Banco de dados e push {#database-and-push}

| Código | Comandos | Significado | Correção |
| --- | --- | --- | --- |
| `DB_URL_MISSING` | `push`, `seed` | Nenhuma URL de banco vinda de `--url` (alias `--db-url`), `dbUrlEnv`, `ACCESSNEXUS_DB_URL`, `SUPABASE_DB_URL` ou `DATABASE_URL`. | Passe `--url` ou defina uma delas (shell, `.env`, `.env.local`). Use `--dry-run` para ver a prévia sem banco. |
| `PG_DRIVER_MISSING` | `push`, `seed`, `init --db-url` | A peer dependency opcional `pg` não está instalada (ou não exporta `Client`). | `npm install -D pg`. |
| `DB_CONNECTION_FAILED` | `push`, `seed`, `init --db-url` | A conexão falhou ou estourou o tempo (10 s por padrão). | Confira URL, senha e rede. Supabase: string do "Session pooler". Local: `?sslmode=disable`. Timeout: `ACCESSNEXUS_DB_CONNECT_TIMEOUT=<seconds>`. |
| `PUSH_ROLE_NO_BYPASSRLS` | `push` | O SQL contém helpers `SECURITY DEFINER`, mas a role conectada não ignora o RLS. Nada foi aplicado. | Conecte como `postgres`, ou rode `ALTER ROLE <role> BYPASSRLS` como superuser. |
| `DESTRUCTIVE_MIGRATION` | `push` | Uma migration pendente remove tabela, coluna ou tipo, faz truncate ou muda o tipo de uma coluna. Nada foi aplicado; `destructive` lista os statements. | Se for um rename: renomeie no schema. Se a perda for intencional: faça backup e rode `push --allow-destructive`. |
| `FOREIGN_POLICIES` | `push` | Uma tabela que o schema gerencia tem policies de RLS cujo nome não é `<prefix>_<table>_<op>` (não foram geradas pelo AccessNexus). Policies permissivas se combinam com OR, então continuariam concedendo acesso. Nada foi aplicado; a mensagem e `foreignPolicies` listam tabela + policy. | Leve para o schema as regras que ainda importam, revise e rode `push --replace-foreign-policies` (remove as policies dentro da transação do push). Veja [Projeto existente](/pt/guide/existing-project). |
| `FOREIGN_TRIGGERS` | `push` | Uma tabela que o schema gerencia tem triggers cujo nome não é `<prefix>_<table>_...` (não foram gerados pelo AccessNexus). Eles disparariam junto com os gerados — depois do `init --db-url`, o original e a cópia importada rodariam os dois. Nada é aplicado; `foreignTriggers` lista quais são. | Leve para o schema o que ainda for necessário (`trigger.custom`), revise e rode `push --replace-foreign-triggers`. |
| `MIGRATION_DRIFT` | `push` | Um arquivo de migration já aplicado foi editado. O push sofreu rollback. | Restaure o arquivo, altere o schema e rode `generate` para gerar uma nova migration `__changes`. |
| `PUSH_FAILED` | `push` | O Postgres rejeitou um arquivo (a mensagem traz o erro SQL; `failed` indica qual). O push roda numa única transação, então tudo sofreu rollback: `applied` é `[]` e `rolledBack` lista os arquivos que tinham rodado. | Corrija a causa no schema (ou no estado do banco), rode `generate` e `push` de novo. |
| `PUSH_WOULD_FAIL` | `diff --against-db`, `push --dry-run` | O ensaio do push foi rejeitado pelo Postgres. `failed` traz `file`, `message`, `sqlState`, `line` e `statement`; `changes` e `wouldApply` trazem o plano parcial até a falha. Nada foi persistido. | Corrija o schema (ou o estado do banco) e gere o plano de novo. |
| `NOT_NULL_ON_NON_EMPTY_TABLE` | `diff --against-db`, `push` | Uma migration pendente adiciona uma coluna `NOT NULL` sem default a uma tabela que tem linhas (`details: { table, column, rows }`). Reportado antes de o Postgres falhar com 23502; nada aplicado. | Adicione a coluna como nullable, faça o backfill com `migration data` e depois torne-a obrigatória. `migration discard` substitui uma migration ainda não enviada. Veja [Coluna obrigatória numa tabela com dados](/pt/guide/cookbook#required-column-on-a-table-with-data). |
| `LIVE_DB_CHANGES` | `diff --against-db --check` | O push mudaria o banco. O plano (`changes`, `riskyChanges`) está no resultado. | Revise e faça o `push`; tire o `--check` para só ler o plano. |
| `PUSH_LOCKED` | `diff --against-db` | Um push segura o advisory lock; o plano ao vivo não espera. | Tente de novo quando o push terminar. |

### Migrations e banco de teste {#migrations-and-test-database}

| Código | Comandos | Significado | Correção |
| --- | --- | --- | --- |
| `NO_MIGRATION_TO_DISCARD` | `migration discard` | Não há snapshot de migration na pasta de migrations. | Rode `generate` antes. |
| `MIGRATION_ALREADY_APPLIED` | `migration discard` | O banco aplicou a migration mais nova; migrations aplicadas são imutáveis. | Mude o schema e gere uma nova migration `__changes`. |
| `MIGRATION_DISCARD_NEEDS_DB` | `migration discard` | Sem URL de banco, o comando não consegue checar que a migration nunca foi aplicada. | Passe `--url` / `--target` (ou defina a variável de ambiente configurada), ou `--force` quando nenhum ambiente a aplicou. |
| `MIGRATION_HISTORY_MISSING` | `migration discard` | O snapshot foi gravado antes da 0.4.1 e não tem registro do estado anterior à migration. Nada foi apagado. | Reconstrua o snapshot anterior à mão, ou gere uma nova migration `__changes` que desfaça a mudança. |
| `DOCKER_NOT_FOUND` | `test-db` | O comando `docker` não foi encontrado. | Instale o Docker (ou abra o Docker Desktop) e rode de novo. |
| `TEST_DB_PORT_IN_USE` | `test-db up` | Algo já escuta na `--port` (padrão 55433). | Passe outra `--port`, ou pare o que a usa. |
| `TEST_DB_START_FAILED` | `test-db up` | O `docker run` falhou (porta ou nome de container em uso), o banco não ficou pronto em 2 minutos, ou a preparação para os testes de RLS falhou. | Libere a porta (`--port`) ou escolha outro `--name`; veja `docker logs <name>`. |

### Adapter e target {#adapter-and-target}

| Código | Comandos | Significado | Correção |
| --- | --- | --- | --- |
| `ADAPTER_NOT_FOUND` | `push`, `seed` | `--adapter <name>` não corresponde a nenhum adapter configurado. | Use um dos listados no hint. |
| `ADAPTER_AMBIGUOUS` | `push`, `seed` | `config.adapters` lista vários adapters e nenhum foi escolhido. | Passe `--adapter` ou `--target`. |
| `ADAPTER_UNSUPPORTED` | `push`, `seed` | O adapter selecionado não é `supabase`. | `adapter: 'supabase'`. |
| `TARGET_NOT_FOUND` | `push`, `seed` | `--target <name>` não está em `config.targets`. | Use um target listado ou defina-o. |
| `TARGET_INVALID` | `push`, `seed` | O target não tem a string `adapter`. | Adicione `adapter: 'supabase'` a ele. |

### Seed

| Código | Comandos | Significado | Correção |
| --- | --- | --- | --- |
| `SEED_NOT_FOUND` | `seed`, `push --seed` | O arquivo de seed não existe. Com `push --seed`, o SQL já foi aplicado. | Crie `accessnexus.seed.ts`, passe `--seed <path>` ou defina `seed` na config. |
| `SEED_EMPTY` | `seed`, `push --seed` | O default export do arquivo de seed não é um objeto ou não tem tabelas. | `export default defineSeed(schema, { table: [rows] })`. |
| `SEED_REMOTE_BLOCKED` | `seed`, `push --seed` | A URL é de um banco Supabase hospedado (`*.supabase.co`, `.com`, `.in`). | Use um banco local, ou `--allow-remote-seed` para um projeto descartável. |
| `SEED_FAILED` | `seed`, `push --seed` | O Postgres rejeitou o seed; ele sofreu rollback. | Rode `push` antes; faça as linhas baterem com o schema (chaves únicas, referências). |

Com `push --seed`, qualquer erro de seed mantém o próprio código, a mensagem ganha o prefixo `Push succeeded, but the seed failed:` e o JSON traz `seed.status: 'failed'`.

### init

| Código | Significado | Correção |
| --- | --- | --- |
| `INIT_NOT_INTERACTIVE` | O `init` faria uma pergunta, mas o stdin não é um TTY (ou `--json` está ativo). | Adicione `--yes`. |
| `INIT_NEEDS_INPUT` | Uma pergunta ficou sem resposta no modo não interativo. | Passe a flag indicada no hint. |
| `INIT_DETECT_FAILED` | Não foi possível detectar o projeto (geralmente falta o `package.json`). | Rode na raiz do projeto, `npm init -y`, ou `init --yes` (cria um `package.json` mínimo). |

### Testes de acesso {#access-tests}

| Código | Comando | Significado | Correção |
| --- | --- | --- | --- |
| `ACCESS_TESTS_FAILED` | `simulate` | Um teste esperava `deny` e o schema permite (um vazamento), ou esperava `allow` e ele nega. O JSON traz o relatório completo. | Leia `reason` e `trace` de cada resultado com `pass: false`. Corrija a policy; só mude a expectativa quando ela estava errada. |
| `ACCESS_TESTS_UNDECIDED` | `simulate` | Nenhum teste falhou, mas algum não pôde ser decidido sem banco: `row` omite uma coluna que a regra lê, ou a regra tem SQL fora do subconjunto avaliado. | Preencha a coluna que o `reason` aponta. Para SQL que o simulador não avalia, passe `--allow-undecided` e cubra a regra com um [teste de banco](/pt/guide/testing). |
| `ACCESS_TESTS_NOT_FOUND` | `simulate` | O arquivo de testes de acesso não existe. | Crie `accessnexus.access.ts`, passe `--access <path>` ou defina `access` na config. |
| `ACCESS_TESTS_INVALID` | `simulate` | A definição tem erros; `issues` lista cada um com seu `path`: `ACCESS_UNKNOWN_TABLE`, `ACCESS_UNKNOWN_COLUMN`, `ACCESS_UNKNOWN_USER` (nem `'anon'` nem uma chave de `users`), `ACCESS_TEST_INVALID` (formato: chave desconhecida, `op` ou `expect` inválido, id de usuário que não é uuid, `changes` fora de um update). | Corrija cada issue. |
| `ACCESS_TESTS_LOAD_FAILED` | `simulate` | O arquivo lançou exceção ao carregar, ou importa um pacote que não está instalado. | Corrija o erro no arquivo (`--verbose` mostra o stack). |

Guia: [Testes de acesso](/pt/guide/access-tests).

### Audit

| Código | Comando | Significado | Correção |
| --- | --- | --- | --- |
| `AUDIT_SOURCE_MISSING` | `audit` | Sem `--project-ref` com `SUPABASE_ACCESS_TOKEN` e sem URL de banco. | Defina o token e passe `--project-ref`, ou passe `--db-url`. |
| `AUDIT_CRITICAL_FINDINGS` | `audit` | Ao menos uma exposição crítica (exit `1`). O relatório continua no `--json`. | Siga o `remediation`: `init --db-url`, corrija as policies, `generate`, `push`, audite de novo. |
| `AUDIT_QUERY_FAILED` | `audit` | Uma consulta de catálogo falhou. | Use um role que leia `pg_catalog`. |
| `AUDIT_API_TOKEN_MISSING`, `AUDIT_API_UNAUTHORIZED`, `AUDIT_API_FORBIDDEN`, `AUDIT_API_NOT_FOUND` | `audit --project-ref` | Token ausente, ou a Management API o recusou ou não achou o projeto. | Crie um token com escopo, confira o ref, ou use `--db-url`. |
| `AUDIT_API_RATE_LIMITED`, `AUDIT_API_UNREACHABLE`, `AUDIT_API_BAD_RESPONSE`, `AUDIT_API_ERROR` | `audit --project-ref` | Limite de taxa (cerca de 120 req/min), falha de rede ou resposta inesperada (endpoint beta). | Tente de novo, ou use `--db-url`. |
| `AUDIT_OWNERSHIP_REQUIRED`, `AUDIT_ANON_KEY_MISSING`, `AUDIT_ANON_KEY_INVALID` | `audit --project-url` | Modo C sem `--i-own-this`, sem a chave anon (`ACCESSNEXUS_ANON_KEY`), ou com chave service-role. | Confirme que o projeto é seu e passe a chave anon/publishable. |
| `AUDIT_BLACKBOX_NO_SCHEMA`, `AUDIT_BLACKBOX_UNREACHABLE`, `AUDIT_BLACKBOX_TIMEOUT`, `AUDIT_BLACKBOX_BAD_RESPONSE` | `audit --project-url` | O anon não lê a raiz OpenAPI, o projeto está inacessível, uma requisição estourou o tempo ou a resposta foi inesperada. | Passe `--tables a,b`, confira a URL, aumente `--request-timeout`. |
| `AUDIT_OUT_WRITE_FAILED` | `audit --out` | Não foi possível gravar o arquivo de snapshot. | Verifique se o diretório existe e é gravável. |
| `AUDIT_ACCESS_WIDENED` | `audit diff` | O acesso foi ampliado, o RLS desligado, uma tabela nova exposta ou surgiu um achado crítico novo (exit `1`; o relatório está no JSON). | Revise `scopeChanges` e `newFindings`, ou use `--allow-widening` se for intencional. |
| `AUDIT_SNAPSHOT_INVALID` | `audit diff` | Uma entrada ilegível, que não é JSON ou não é um snapshot de `audit --out` de um `formatVersion` suportado. | Crie com `accessnexus audit --out <file>`. |
| `TELEMETRY_STATE_WRITE_FAILED` | `telemetry` | Não foi possível gravar o arquivo de estado da telemetria no diretório de configuração do usuário. | Verifique as permissões, ou aponte `ACCESSNEXUS_CONFIG_DIR` para um diretório gravável. |

### Interno {#internal}

| Código | Exit | Significado | Correção |
| --- | --- | --- | --- |
| `INTERNAL_ERROR` | `2` | Qualquer exceção inesperada: um bug do AccessNexus. | Rode de novo com `--verbose` (ou `DEBUG=accessnexus`) e reporte o stack trace. |

## Issues de schema {#schema-issues}

Verificações estáticas rodadas por `validate`, `generate`, `diff` e `push`. No Database mode, as verificações que precisam da lista de colunas são puladas, e `UNKNOWN_TABLE` vira warning em vez de erro.

### Estrutura do schema {#schema-structure}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `SCHEMA_NOT_AN_OBJECT` | error | `(default export)` | O default export não é um objeto. | `export default defineSchema({ ... })`. |
| `SCHEMA_EMPTY` | warning | `(schema)` | O schema não tem tabelas. | Adicione tabelas. |
| `INVALID_TABLE` | error | `<table>` | Uma entrada de tabela não é um objeto. | `<table>: table({ ... })`. |
| `RPC_IN_TABLES` | error | `<table>` | Um `rpc()` foi colocado no meio das tabelas. | Passe-o em `defineSchema(tables, { rpcs: { ... } })`. |
| `UNKNOWN_TABLE_KEY` | error | `<table>.<key>` | Opção de tabela desconhecida (seria ignorada, ex.: `polices`), ou tabelas aninhadas sob uma chave como `tables:`. | Use a opção sugerida; válidas: `columns`, `primaryKey`, `compositePrimaryKey`, `references`, `onDelete`, `policies`, `triggers`, `enableRLS`, `indexes`, `softDelete`, `realtime`. |
| `MISSING_COLUMNS` | error | `<table>.columns` | Algumas tabelas declaram `columns` e esta não. | Declare colunas em todas as tabelas (manual) ou em nenhuma (Database mode). |

### Identificadores {#identifiers}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `INVALID_IDENTIFIER` | error | tabela, coluna, `rpcs.<name>` ou trigger | Uma tabela, coluna, RPC, `name` de `lockColumns` ou `name` de trigger `custom` não está em snake_case minúsculo (um `_` no início é permitido). | Renomeie, ex.: `user_profiles`. |
| `INVALID_PRIMARY_KEY` | error | `<table>.compositePrimaryKey` ou `<table>.softDelete` | `compositePrimaryKey` lista menos de duas colunas, aparece junto com `primaryKey`, ou é combinada com `softDelete`. | Use `primaryKey` para uma coluna, `compositePrimaryKey` para várias, e uma chave única para soft delete. |
| `RESERVED_IDENTIFIER` | error | tabela ou coluna | Um nome de tabela ou coluna é palavra reservada do SQL (`order`, `user`, `group`, ...). Os identificadores são emitidos sem aspas. | Renomeie, ex.: `orders`, `user_id`. |

### Colunas {#columns}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `INVALID_COLUMN` | error | `<table>.columns.<col>` | Uma coluna não é nem uma string de tipo nem `{ type, ... }`. | `email: 'text'` ou `email: { type: 'text', unique: true }`. |
| `UNKNOWN_COLUMN_TYPE` | error | `<table>.columns.<col>`, `rpcs.<name>.args.<arg>` | Tipo de coluna ou de argumento de RPC desconhecido. | Use um [tipo suportado](/pt/api/schema#column-types); o hint sugere um para aliases comuns. |
| `UNKNOWN_ENUM` | error | `<table>.columns.<col>`, `rpcs.<name>...` | Um tipo `'enum:<name>'` nomeia um enum que não foi declarado. | `const <name> = defineEnum('<name>', [...])` e `defineSchema(tables, { enums: [<name>] })`. Veja [defineEnum](/pt/api/tenancy#defineenum). |
| `INVALID_DEFAULT` | error | `<table>.columns.<col>.default` | O `default` é uma palavra solta que o Postgres leria como nome de coluna, ou um default de enum que não é um dos valores. | Coloque aspas nos literais dentro da string: `default: "'todo'"`; funções como estão: `'now()'`. |
| `NO_PRIMARY_KEY` | warning | `<table>.primaryKey` | A tabela não tem `primaryKey`. | `primaryKey: 'id'` (necessário para `findById`, update/delete por id, soft delete, upserts do seed). |
| `UNKNOWN_COLUMN` | error | onde a coluna é usada | Uma coluna citada em `primaryKey`, `references`, `onDelete`, `softDelete`, `indexes`, numa regra de policy (`isOwner`, `belongsTo` e suas chaves `through` e `where`, `matchesField`) ou num trigger (`updatedAt`, `softDelete`, `auditLog.columns`, `lockColumns`) não existe. | Use uma coluna listada ou adicione-a em `columns`. |

### Chaves e referências {#keys-and-references}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `INVALID_REFERENCE` | error | `<table>.references.<col>` | Não está no formato `table.column` nem `schema.table.column`. | `'profiles.id'`, `'auth.users.id'`. |
| `UNKNOWN_TABLE` | error (manual), warning (Database) | path de referência, policy ou trigger | Uma referência, um `through.table` de `belongsTo`, um `belongsTo` sem `through` (precisa de `profiles`) ou um destino de `auditLog` cita uma tabela que não está no schema. | Defina a tabela, corrija a grafia ou use `schema.table.column` para tabelas fora de `public`. |
| `INVALID_ON_DELETE` | error | `<table>.columns.<col>` ou `<table>.onDelete.<col>` | Ação desconhecida, `onDelete` numa coluna sem `references`, ou `'set null'` numa coluna `NOT NULL`. | Use `'cascade' \| 'set null' \| 'restrict' \| 'no action'`; adicione `references`; torne a coluna nullable. |
| `CASCADE_INTO_SOFT_DELETE` | error | `<table>.onDelete.<col>` | `onDelete: 'cascade'` numa tabela com soft delete: os filhos continuariam apontando para um pai excluído. | `'restrict'` (faça soft delete dos filhos antes), `'set null'`, ou remova `softDelete`. |

### RLS e policies {#rls-and-policies}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `NO_POLICIES` | warning | `<table>.policies` | Sem policies: o RLS está ligado, então a API (anônimo e logado) não consegue ler nem gravar a tabela. | Adicione policies se o client usa a tabela; mantenha assim para tabelas só de servidor (ou `policy.none()` por operação). |
| `RLS_DISABLED` | warning | `<table>.enableRLS` | `enableRLS: false`: qualquer um com a anon key consegue ler e gravar a tabela. | Remova `enableRLS: false` e adicione policies. |
| `RLS_DISABLED_WITH_POLICIES` | error | `<table>.enableRLS` | `enableRLS: false` junto com `policies`. | Remova `enableRLS: false`. |
| `INVALID_POLICIES` | error | `<table>.policies` | `policies` não é um objeto. | `{ select: policy.isAuthenticated() }`. |
| `UNKNOWN_POLICY_OPERATION` | error | `<table>.policies.<op>` | A chave não é `select`, `insert`, `update`, `delete` nem `all` (ex.: `read`, `create`). | Use os nomes das operações SQL, ou `all` para uma regra em todas as operações; `read`/`create` pertencem ao `definePermissions`. |
| `INVALID_POLICY_RULE` | error | `<table>.policies.<op>` | Não foi construída com `policy.*` (ex.: `'public'`), `hasRole` sem role, ou `custom` com expressão vazia. | `policy.public()`, `policy.hasRole('admin')`, uma expressão SQL não vazia. |
| `UNKNOWN_POLICY_KIND` | error | `<table>.policies.<op>` | Um objeto de regra tem um `kind` desconhecido. | Construa as regras com `policy.*`. |
| `EMPTY_COMBINATOR` | error | `<table>.policies.<op>` | `policy.any([])` ou `policy.all([])`. | Passe pelo menos uma regra, ou use `policy.none()`. |
| `OWNER_COLUMN_NOT_UUID` | error | `<table>.policies.<op>` | `policy.isOwner(col)` numa coluna que não é `uuid`. | Torne a coluna `uuid`. |
| `INVALID_ENUM_VALUE` | error | `<table>.policies.<op>` | Um valor de `through.where` do `belongsTo` não é valor daquela coluna enum (ex.: uma role com erro de digitação). | Use um dos valores listados. |

### Avisos e erros de segurança {#security-warnings-and-errors}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `PUBLIC_WRITE` | warning | `<table>.policies.<insert\|update\|delete>` | `policy.public()` deixa visitantes anônimos gravarem. | `isAuthenticated()`, `isOwner(col)`, uma regra de tenant ou `policy.none()`. Mantenha `public()` só para um formulário anônimo intencional, combinado com uma verificação. |
| `USER_ROW_INSERT_OPEN` | warning | `<table>.policies.insert` | A primary key referencia `auth.users.id`, mas o `insert` é `isAuthenticated()` ou `public()`: qualquer um consegue criar a linha de outro usuário. | `insert: policy.isOwner('<pk>')`. |
| `GLOBAL_ROLE_IN_TENANT_TABLE` | warning | `<table>.policies.<op>` | A tabela verifica membership do tenant, mas também usa uma role global da aplicação (`hasRole` ou um array de roles). | Para roles de org/time, use `{ scope: 'tenant', roles }` ou `belongsTo(..., { where: { role } })`. |
| `TENANT_PARENT_UNCHECKED` | warning | `<table>.references.<col>` | Uma linha com escopo de tenant referencia outra tabela com escopo de tenant e nada verifica se as duas estão no mesmo tenant (foreign keys ignoram o RLS). | Adicione `trigger.sameTenant({ column, references, tenantColumn })` (o hint o escreve por inteiro), e `trigger.lockColumns` na coluna de tenant. Veja [`sameTenant`](/pt/api/trigger#sametenant). |
| `BELONGS_TO_PROFILE_WRITABLE` | error | `<table>.policies.<op>` | `belongsTo(col)` sem `through` confia em `profiles.<col>`, mas os usuários conseguem inserir profiles ou atualizar essa coluna (ou profiles está com RLS desligado). | Use `through` (tabela de membership), ou faça `profiles.<col>` ser gravada só pelo servidor: `insert: policy.none()` e `trigger.lockColumns({ columns: ['<col>'] })`. |
| `UNWRAPPED_AUTH_CALL` | warning | policy, trigger `lockColumns` ou `rpcs.<name>.body` | Um `auth.uid()`, `auth.jwt()` ou `auth.role()` sem wrapper em `policy.custom`, num `unless` de `lockColumns` ou no body de uma RPC é reavaliado a cada linha. | Escreva `(SELECT auth.uid())`. |

### SQL de migration {#migration-sql}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `NOT_NULL_COLUMN_ADDED` | warning | `<table>.columns.<col>` | Reportado pelo `generate` e pelo `diff` (em `warnings`), não pelo `validate`: uma migration nova adiciona uma coluna `NOT NULL` sem default a uma tabela existente, então o `push` falha quando a tabela tem linhas. | Dê um default, ou adicione como nullable, faça o backfill com `migration data` e depois torne-a obrigatória. Veja [Coluna obrigatória numa tabela com dados](/pt/guide/cookbook#required-column-on-a-table-with-data). |
| `SQL_REJECTED` | error | `rpcs.<name>`, `<table>.triggers[<i>]`, `<table>.policies.<op>` (ou o arquivo) | Reportado pelo `validate --against-db`: o Postgres rejeitou o SQL gerado para aquele item do schema (um `policy.custom`, corpo de `trigger.custom`, corpo de RPC, `check` ou `default`). O comando falha com `SCHEMA_VALIDATION_FAILED`. | Corrija o SQL naquela parte do schema e rode `validate --against-db` de novo. Nada foi persistido. |

### Triggers

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `INVALID_TRIGGERS` | error | `<table>.triggers` | `triggers` não é um array. | `triggers: [trigger.updatedAt('updated_at')]`. |
| `INVALID_TRIGGER` | error | `<table>.triggers[<i>]` | Não foi construído com `trigger.*`; kind desconhecido; `lockColumns` sem exatamente um de `columns` / `except`; `custom` sem eventos, com evento desconhecido, `functionBody` vazio ou `security` diferente de `'invoker'`/`'definer'`; opção ausente ou errada em `keepAtLeastOne` (`column`, `value`, `scope`, um único `primaryKey` na tabela), `sameTenant` (`column`, `references`, `tenantColumn`), `memberOfTenant` (`column`, `tenant: { table, userColumn, tenantColumn }`) ou `onAuthUserCreated` (`columns` com uma expressão SQL não vazia por coluna). | Corrija a opção indicada na mensagem. |
| `DUPLICATE_TRIGGER` | error | `<table>.triggers[<i>]` | Dois triggers geram o mesmo nome na mesma tabela (comparado como o Postgres o guarda: minúsculas, cortado em 63 bytes) e substituiriam um ao outro. | Dê a cada um um `name` curto e distinto (todo builder com a opção `name`); não remova uma proteção de tenant para calar o erro; não adicione `trigger.softDelete` quando a tabela define `softDelete`. |
| `AUDIT_TABLE_MISMATCH` | error | `<table>.triggers[<i>]` | A tabela de auditoria não tem `table_name`, `operation`, `old_data`, `new_data`, `changed_at`, ou tem colunas obrigatórias que o trigger nunca preenche. | Adicione essas colunas; torne as outras nullable ou dê um default a elas. |
| `AUDIT_INSERT_OPEN` | warning | `<audit>.policies.insert` | A tabela de auditoria deixa usuários da API inserirem (entradas forjadas). O trigger não precisa disso. | `insert: policy.none()`. |

### RPCs

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `INVALID_RPC` | error | `rpcs.<name>` | Uma entrada de `rpcs` não foi criada com `rpc()`, ou sua `volatility` não é `'volatile'` / `'stable'` / `'immutable'`. | `rpcs: { name: rpc({ ... }) }`. |
| `INVALID_RPC_RETURNS` | error | `rpcs.<name>.returns` | `returns` é um tipo desconhecido, um `{ table: {} }` vazio, um `{ setof }` que não é tabela do schema nem tipo de coluna, ou outro formato. | Um tipo de coluna, `'void'`, `{ table: { col: 'type' } }` ou `{ setof: 'table_name' }`. Os nomes das colunas de resultado são checados como `INVALID_IDENTIFIER` e os tipos como `UNKNOWN_COLUMN_TYPE`. |
| `RPC_VOLATILITY_CONFLICT` | error | `rpcs.<name>.volatility` | `immutable` contradiz `volatility` (ex. `immutable: true, volatility: 'stable'`). | Mantenha só `volatility`. |
| `INVALID_FUNCTION_SET` | error | `rpcs.<name>.set`, `<table>.triggers[<i>].set` | `set` não é um objeto, uma chave não é nome de parâmetro de configuração, ou um valor não é string. | `set: { row_security: 'off' }`. |
| `SEARCH_PATH_PINNED` | warning | `rpcs.<name>.set.search_path`, `<table>.triggers[<i>].set.search_path` | `set.search_path` difere de `pg_catalog, public, pg_temp`; funções geradas sempre fixam esse valor, então ele é ignorado. | Remova e qualifique com o schema tudo que está fora de `public` no corpo. |

As RPCs também produzem `INVALID_IDENTIFIER` (nome ou nome de argumento), `UNKNOWN_COLUMN_TYPE` (tipo de argumento), `INVALID_DEFAULT` (um default de argumento que não é uma string SQL, ou um argumento sem default depois de um com default) e `UNWRAPPED_AUTH_CALL` (body).

### Realtime {#realtime}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `INVALID_REALTIME` | error | `<table>.realtime` | `realtime` não é `true`, `false` nem `{ replicaIdentity: 'default' \| 'full' }`. | Use um desses valores. |
| `REALTIME_NOT_READABLE` | warning | `<table>.realtime` | A tabela está publicada mas não tem policy de select (ou tem `policy.none()`): o Realtime entrega uma mudança só a quem tem a linha visível pela policy de SELECT, então ninguém recebe nada. | Adicione `policies.select`. |
| `REALTIME_RLS_DISABLED` | warning | `<table>.realtime` | A tabela está publicada com `enableRLS: false`: todo assinante, inclusive anon, recebe toda mudança de linha. | Remova `enableRLS: false` e adicione uma policy de select. |
| `REALTIME_REPLICA_FULL_WITH_RLS` | warning | `<table>.realtime.replicaIdentity` | `replicaIdentity: 'full'` numa tabela com RLS: o Supabase continua enviando só a primary key em `old`, então isso apenas aumenta o WAL. | Remova `replicaIdentity`. |
| `INVALID_CHANNEL` | error | `channels.<name>...` | `channels` não é um objeto; um canal não foi criado com `channel()`; opção desconhecida; `topic` inválido (caracteres, sem prefixo, mais de um parâmetro); `table` sem `{param}` no tópico ou com primary key composta; um `{placeholder}` em `policy.custom` que não é o parâmetro do tópico. | Corrija a opção citada na mensagem; tópicos são como `'lobby'` ou `'room:{id}'`. |
| `CHANNEL_RULE_NOT_SUPPORTED` | error | `channels.<name>.<broadcast\|presence>.<receive\|send>` | Uma regra que lê colunas de uma linha de tabela (`isOwner`, `belongsTo`, `matchesField`, `withCheck`): as policies de canal rodam em `realtime.messages`. | `true`, `isAuthenticated`, `public`, `none`, `hasRole`, `custom` (com `{param}`), `any` / `all`; defina `table` para exigir que o usuário consiga ler a linha. |
| `CHANNEL_TABLE_NOT_READABLE` | warning | `channels.<name>.table` | A tabela do canal não tem policy de select, então a checagem da linha nunca passa. | Adicione uma policy de select à tabela. |
| `CHANNEL_PUBLIC_SEND` | warning | `channels.<name>.<broadcast\|presence>.send` | Usuários anônimos podem enviar ou registrar presença. | Use `true` ou uma regra mais restrita. |
| `CHANNEL_CLOSED` | warning | `channels.<name>` | O canal não tem regra de receive nem de send. | Adicione regras, ou remova o canal. |

Os canais também produzem `INVALID_IDENTIFIER` (nome fora de snake_case ou com mais de 40 caracteres), `UNKNOWN_TABLE` (`table`), `INVALID_POLICY_RULE`, `EMPTY_COMBINATOR` e `UNWRAPPED_AUTH_CALL` (`policy.custom`).

### Edge Functions {#edge-functions}

| Código | Severidade | Path | Significado | Correção |
| --- | --- | --- | --- | --- |
| `INVALID_EDGE_FUNCTION` | error | `functions...` | `functions` não é um objeto; um nome não é feito de letras minúsculas/dígitos unidos por `-` ou `_` (ou tem mais de 63 caracteres); dois nomes dão o mesmo nome camelCase no SDK; opção desconhecida; `auth` não é `'user'`, `'publishable'`, `'secret'`, `'none'` nem um array não vazio deles com `'none'` por último; `input` / `output` não é um objeto (ou, em `output`, um tipo ou `'void'`). | Corrija a opção citada na mensagem. |
| `EDGE_FUNCTION_PUBLIC` | warning | `functions.<name>.auth` | A função aceita chamadas sem nenhuma credencial (`verify_jwt = false`). | Mantenha para webhooks que verificam uma assinatura; caso contrário use `'user'` ou `'secret'`. |
| `TABLE_NAME_CLASH` | error | `functions` ou `channels` | Uma tabela tem o mesmo nome de `client.functions` / `client.channels` do SDK, que o schema também declara. | Renomeie a tabela. |

Nomes de campo são checados como `INVALID_IDENTIFIER` e tipos de campo / de saída como `UNKNOWN_COLUMN_TYPE` (`varchar(n)` é aceito).
