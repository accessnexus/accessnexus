# Testes de acesso {#access-tests}

O `validate` prova que o schema está bem formado. Os testes de acesso provam o que ele **significa**: quem consegue ler e escrever cada linha, e quem não consegue. Você declara isso uma vez em `accessnexus.access.ts`, e o `accessnexus simulate` confere contra o schema **sem banco de dados**: sem Docker, sem connection string, em poucos milissegundos. Ele sai com `1` quando uma expectativa falha, então uma mudança de schema que abre uma tabela para o usuário errado quebra o CI antes de qualquer SQL ser gerado.

## Escreva os testes {#write-the-tests}

```ts
// accessnexus.access.ts
import { defineAccessTests } from 'accessnexus';
import schema from './accessnexus.schema.js';

const ALICE = '00000000-0000-4000-8000-000000000001';
const BOB = '00000000-0000-4000-8000-000000000002';
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';

export default defineAccessTests(schema, {
  users: { alice: { id: ALICE }, bob: { id: BOB } },
  rows: { org_members: [{ org_id: ORG, user_id: ALICE, role: 'owner' }] },
  tests: [
    { as: 'alice', op: 'select', table: 'projects', row: { org_id: ORG }, expect: 'allow' },
    { name: 'quem é de fora não lê nada', as: ['bob', 'anon'], op: 'select', table: 'projects', row: { org_id: ORG }, expect: 'deny' },
    { as: 'bob', op: 'insert', table: 'projects', row: { org_id: ORG, created_by: BOB }, expect: 'deny' },
    { as: 'alice', op: 'update', table: 'projects', row: { org_id: ORG, created_by: ALICE }, changes: { name: 'Novo nome' }, expect: 'allow' },
  ],
});
```

| Chave | O que é |
| --- | --- |
| `users` | Quem faz as requisições, por nome. `id` é o `auth.uid()` (um uuid); `appRole` é o `app_metadata.role`, que o [`policy.hasRole`](/pt/api/policy#hasrole) lê; `email` e `claims` vão para o JWT. |
| `rows` | Linhas que existem, por tabela: o que `belongsTo`, `sharesTenant` e os escopos de tenant consultam (memberships, profiles). Tabela omitida é tabela vazia. |
| `tests` | Uma requisição da API cada: `as` (uma chave de `users`, `'anon'` ou um array delas), `op`, `table`, `row`, `expect: 'allow' \| 'deny'` e um `name` opcional. |

`row` é a linha existente que a requisição atinge (`select`, `update`, `delete`) ou a linha sendo inserida (`insert`). Um `update` também recebe `changes`, as colunas que ele altera. Um `insert` recebe `returning: true` quando o app lê a linha de volta (`.insert().select()`, o que o `create` do SDK faz): nesse caso a policy de SELECT também se aplica à linha nova.

O TypeScript checa os nomes de usuário em `as`. Nomes de tabela e de coluna são checados quando o arquivo roda: um erro de digitação interrompe o `simulate` com `ACCESS_TESTS_INVALID` e o caminho de cada erro (`tests[2].row.owner`), antes de qualquer teste ser avaliado.

## Rode {#run-them}

```bash
npx accessnexus simulate          # sai com 1 quando uma expectativa falha
npx accessnexus simulate --json   # um objeto JSON, para agentes e CI
```

```text
  ✓ alice can select projects  allowed
  ✓ quem é de fora não lê nada (bob)  denied (zero rows)
  ✓ quem é de fora não lê nada (anon)  denied (zero rows)
  ✗ bob cannot insert projects  allowed
      expected deny, got allow: insert WITH CHECK: passed
      insert WITH CHECK → true
        isAuthenticated() → true

  3 passed, 1 failed (4 tests)
  Policies no test exercises (2): projects.update, projects.delete
```

Um teste que falha mostra a cláusula e a regra que decidiram; `--explain` imprime essa árvore também para os testes que passam. A última linha lista as policies que nenhum teste toca: adicione um teste `deny` para cada uma que protege alguma coisa. Flags e formato do JSON: [referência da CLI](/pt/api/cli#simulate).

## O que é simulado {#what-is-simulated}

O simulador avalia as cláusulas que o Postgres avalia para o statement, na mesma ordem, a partir das mesmas regras que geram o SQL:

- o papel para o qual cada policy é concedida (`TO`): uma requisição anônima não tem policy, a não ser que algum ramo possa passar sem usuário, e não tem policy de escrita sem um `policy.public()` explícito;
- `USING` nas linhas existentes e `WITH CHECK` nas linhas escritas, incluindo os modos do [`policy.withCheck`](/pt/api/policy#withcheck) e os pins de escrita do [`definePermissions`](/pt/guide/permissions);
- a policy de SELECT que um `UPDATE` ou `DELETE` com filtro também exige, na linha existente e na linha escrita (um update que tira a linha da sua própria vista é erro);
- deny-all em tabela sem policies, e acesso aberto com `enableRLS: false`;
- a guarda de soft delete e o [`trigger.lockColumns`](/pt/api/trigger#lockcolumns), incluindo `unless`.

Uma negação informa como o Postgres recusaria: com erro (`42501`) ou com zero linhas e sem erro, como em [Como uma negação aparece](/pt/guide/testing#how-a-denial-shows).

Essas respostas são conferidas contra um Postgres real: a suíte de testes do próprio pacote roda cada cenário de um schema de 15 tabelas no simulador e no SQL gerado, e exige resultados idênticos.

## Quando um teste fica indeciso {#when-a-test-is-undecided}

O simulador nunca chuta. Um teste fica `undecided`, e reprova a execução, quando:

- **a linha omite uma coluna que a regra lê.** Preencha (`null` para NULL do SQL); o motivo diz qual coluna.
- **a regra contém SQL que ele não avalia.** `policy.custom`, `matchesField` e `unless` são avaliados quando são lógica sobre colunas, literais e quem chama: `=`, `<>`, `<` `>` em números, `AND` / `OR` / `NOT`, `IS [NOT] NULL`, `IS [NOT] DISTINCT FROM`, `IN (...)`, `= ANY (ARRAY[...])`, casts, `coalesce`, `lower` / `upper`, `auth.uid()`, `auth.jwt() ->> '...'`, `auth.role()`, `auth.email()`. Subqueries, `EXISTS`, outras funções, `now()`, `LIKE` e aritmética, não.

Uma regra que não pode ser avaliada só importa quando poderia mudar a resposta: `any([isOwner('user_id'), custom('EXISTS (...)')])` continua decidido para o dono. Para o resto, passe `--allow-undecided` e cubra a regra com um [teste de banco](/pt/guide/testing).

No [modo Database](/pt/guide/schema#database-mode) o schema não conhece os tipos das colunas, então os valores são comparados como foram escritos.

## O que não é simulado {#what-is-not-simulated}

- Outros triggers: `trigger.custom`, [`sameTenant`](/pt/api/trigger#sametenant), [`memberOfTenant`](/pt/api/trigger#memberoftenant), [`keepAtLeastOne`](/pt/api/trigger#keepatleastone). Uma escrita permitida numa tabela que os tem vem com uma nota.
- Constraints (`check`, `unique`, chaves estrangeiras).
- RPCs e código com service role: `SECURITY DEFINER` ignora o RLS, então uma RPC é uma porta de entrada própria. Uma RPC invoker roda sob RLS, mas os statements são dela: um `UPDATE` sem `WHERE`, por exemplo, não passa pela policy de SELECT como uma requisição da API passa.
- Upserts (`ON CONFLICT`): teste o insert e o update separadamente.
- Um trigger custom `BEFORE` que reescreve a linha (por exemplo, carimbando `owner_id`): o simulador confere a linha como foi enviada, e avisa numa nota.
- Qualquer coisa no banco que o schema não gerou, como policies criadas à mão. O `push` recusa essas (`FOREIGN_POLICIES`) até você substituí-las.
- Canais de Realtime e Edge Functions.

Ou seja: um `deny` provado aqui vale para acesso direto à tabela pela API, e um `allow` significa que o RLS deixa a requisição passar. Caminhos por RPC precisam de um [teste de banco](/pt/guide/testing).

## No CI {#in-ci}

```yaml
# .github/workflows/access.yml
name: access
on: [pull_request]
jobs:
  simulate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npm ci
      - run: npx accessnexus validate
      - run: npx accessnexus simulate
```

Sem service container e sem secrets: o job só lê o schema.

::: warning Atenção
Não enfraqueça um teste para ele passar. Um `expect: 'deny'` que agora dá `allow` é um vazamento que a mudança introduziu.
:::

## Num test runner {#in-a-test-runner}

O mesmo simulador é uma função em `accessnexus/testing`:

```ts
import { createAccessSimulator } from 'accessnexus/testing';
import schema from './accessnexus.schema.js';

const ALICE = { id: '00000000-0000-4000-8000-000000000001' };
const ORG = 'aaaaaaaa-0000-4000-8000-000000000001';
const sim = createAccessSimulator(schema, { rows: { org_members: [{ org_id: ORG, user_id: ALICE.id, role: 'owner' }] } });

export const member = sim.check(ALICE, { op: 'select', table: 'projects', row: { org_id: ORG } });
export const visitor = sim.check(null, { op: 'select', table: 'projects', row: { org_id: ORG } });
// member.outcome === 'allow'; visitor.outcome === 'deny', visitor.denial === 'no_rows', visitor.reason diz por quê
```

`runAccessTests(schema, tests)` roda uma definição de `defineAccessTests` e devolve o mesmo relatório do `simulate --json`.

## Testes de acesso ou testes de banco? {#access-tests-or-database-tests}

| | Testes de acesso (`simulate`) | [Testes de banco](/pt/guide/testing) (`accessnexus/testing`) |
| --- | --- | --- |
| Precisa de | o schema | Docker, schema aplicado, fixtures |
| Velocidade | milissegundos | segundos |
| Cobre | policies de RLS, guarda de soft delete, `lockColumns` | tudo o que o Postgres executa: todos os triggers, constraints, RPCs |
| SQL cru | um subconjunto; o resto fica `undecided` | tudo |
| Melhor para | um gate em todo pull request | os caminhos que o simulador não consegue decidir |

Use os dois: testes de acesso para as regras de acesso a cada mudança, testes de banco para RPCs, triggers custom e SQL que o simulador deixa indeciso.

## Um exemplo completo {#a-full-example}

`examples/saas-teams/accessnexus.access.ts`, no repositório, declara as regras de acesso do schema multi-tenant de exemplo que fica ao lado (isolamento entre tenants, papéis, memberships, convites) em cerca de quarenta requisições. A [suíte de banco](/pt/guide/testing#a-full-suite) dele cobre as RPCs de convite e os triggers de tenant.
