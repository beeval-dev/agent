# @beeval/agent

In English: [README.md](README.md).

O comando `beeval` roda um agente do beeval na sua máquina e dispara os testes de um projeto
por uma pipeline de CI. Precisa do Node.js 22+ em Windows, macOS ou Linux, e de mais nada.

## Rodar um agente

```sh
export BEEVAL_TOKEN=<token do agente>
npx @beeval/agent executor --server https://beeval.exemplo.com/api
```

O agente pega o trabalho pedido no beeval e roda nos navegadores desta máquina. Ele baixa os
navegadores dados ao token dele para as suas pastas de usuário, sem administrador: o Firefox
(a versão do Playwright) e o Chrome for Testing. O Edge é o que já está instalado; o agente
nunca o instala. Um navegador que ele não consegue baixar ou abrir fica indisponível, e o
agente não pega trabalho que peça por ele.

Com um token de CI/CD, `beeval executor --once` pega um trabalho, ou nenhum, e termina. A
referência completa está no manual de uso,
[linha-de-comando.md](../../docs/manual/pt-BR/linha-de-comando.md).

## O agente em segundo plano, e os testes do servidor

```sh
npx @beeval/agent start --server https://beeval.exemplo.com/api --token <token> --allow 'loja.interna,*.corp.exemplo'
npx @beeval/agent status [--json]
npx @beeval/agent restart
npx @beeval/agent stop
```

O agente é um processo em segundo plano desta máquina. Para cada sessão ele abre um
navegador sem janela, que só alcança os endereços de `--allow`. O `status` diz o que a
máquina roda e, em uma linha cada, o que falta. A referência
completa está no manual, [agentes.md](../../docs/manual/pt-BR/agentes.md) e
[linha-de-comando.md](../../docs/manual/pt-BR/linha-de-comando.md).

Em uma pipeline:

```sh
npx @beeval/agent start --ephemeral --wait --server https://beeval.exemplo.com/api --allow 'loja.interna'
npx @beeval/agent test run --all --wait --junit beeval-results.xml --server https://beeval.exemplo.com/api
npx @beeval/agent stop
```

## Entradas

Toda opção tem uma variável, e a opção vence. Estes comandos nunca perguntam nada.

| Opção                 | Variável                                    |                                                                   |
| --------------------- | ------------------------------------------- | ----------------------------------------------------------------- |
| `--server`            | `BEEVAL_SERVER`                             | o endereço da API do beeval                                       |
| `--token`             | `BEEVAL_AGENT_TOKEN`                        | token reutilizável para pipelines (segredo)                       |
| `--allow`             | `BEEVAL_AGENT_ALLOW`                        | hosts que os navegadores podem abrir; obrigatória                 |
| `--tags`              | `BEEVAL_AGENT_TAGS`                         | etiquetas suas                                                    |
| `--capacity`          | `BEEVAL_AGENT_CAPACITY`                     | sessões web ao mesmo tempo, padrão 2                              |
| `--browsers`          | `BEEVAL_AGENT_BROWSERS`                     | `chromium`, `firefox`, `webkit`; padrão `chromium`                |
| `--pin`               | `BEEVAL_AGENT_PIN`                          | mantém esta versão; o agente não se atualiza sozinho              |
| `--name`              | `BEEVAL_AGENT_NAME`                         | padrão: o nome do host, ou `ci-<host>-<aleatório>` quando efêmero |
| `--ephemeral`         | `BEEVAL_AGENT_EPHEMERAL`                    | sai da lista de agentes ao parar                                  |
| `--wait`, `--timeout` | `BEEVAL_AGENT_WAIT`, `BEEVAL_AGENT_TIMEOUT` | volta quando estiver conectado                                    |
|                       | `BEEVAL_TOKEN`                              | o token dos comandos `executor` e `test` (segredo)                |
|                       | `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`        | um proxy, e a autoridade dele se ele inspeciona TLS               |

O estado fica em `$XDG_CONFIG_HOME/beeval-agent` (no Windows, `%APPDATA%\beeval-agent`; ou
`BEEVAL_AGENT_HOME`), com arquivos 0600 onde o sistema tem bits de permissão. O código de uso
único e o token de pipeline nunca são gravados ali; a credencial que o beeval devolve é, num
arquivo próprio. O log do agente é o `agent.log` da mesma pasta.

O comando fala inglês ou português conforme o seu sistema. `--lang en` ou `--lang pt`, ou
`BEEVAL_LANG`, escolhem um.

## Códigos de saída

0 feito ou nada a fazer, 1 uso errado, 2 falta na máquina algo que o agente não conseguiu obter, 3 registro recusado, 4
beeval inacessível, 5 tempo esgotado, 6 o agente parou, 10 um teste falhou, 11 uma execução
não terminou, 12 `BEEVAL_TOKEN` recusado ou revogado.

## Licença

Apache License 2.0. Veja `LICENSE`. O motor que o `beeval executor` baixa do seu servidor do beeval
não faz parte deste pacote e tem licença própria, que o comando mostra antes de o motor rodar
pela primeira vez.
