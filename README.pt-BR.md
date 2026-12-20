# @beeval/agent

In English: [README.md](README.md).

O comando `beeval` roda um agente do beeval na sua máquina e dispara os testes de um projeto
por uma pipeline de CI. Precisa do Node.js 22+ em Windows, macOS ou Linux, e de mais nada.

## Rodar um agente

```sh
export BEEVAL_TOKEN=<token do agente>
npx @beeval/agent executor
```

O agente pega o trabalho pedido no beeval e roda nos navegadores desta máquina. Ele baixa os
navegadores dados ao token dele para as suas pastas de usuário, sem administrador: o Firefox
(a versão do Playwright) e o Chrome for Testing. O Edge é o que já está instalado; o agente
nunca o instala. Um navegador que ele não consegue baixar ou abrir fica indisponível, e o
agente não pega trabalho que peça por ele.

Com um token de CI/CD, `beeval executor --once` pega um trabalho, ou nenhum, e termina. A
referência completa está no manual de uso,
[beeval.dev/manual/linha-de-comando](https://beeval.dev/manual/linha-de-comando).

## Os testes do servidor, por uma pipeline

```sh
export BEEVAL_TOKEN=<token de CI/CD>
npx @beeval/agent test run --all --wait --junit beeval-results.xml
```

`beeval test list` lista os testes guardados no servidor, e `beeval test stop` para uma
execução.

## Entradas

Toda opção tem uma variável; a opção vale mais. Numa pipeline estes comandos nunca perguntam
nada.

| Opção      | Variável                             |                                                                        |
| ---------- | ------------------------------------ | ---------------------------------------------------------------------- |
| `--server` | `BEEVAL_SERVER`                      | opcional: outro servidor do beeval, padrão `https://beeval.dev/api`    |
|            | `BEEVAL_TOKEN`                       | o token de agente ou de CI/CD (segredo)                                |
|            | `BEEVAL_SERVER_KEY`                  | opcional: a chave de um servidor atrás de proteção de acesso (segredo) |
| `--lang`   | `BEEVAL_LANG`                        | `en` ou `pt`; padrão: o idioma do seu sistema                          |
|            | `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS` | um proxy, e a autoridade dele se ele inspeciona TLS                    |

`beeval login [--server <url>]` guarda o servidor e o token para você, e `beeval logout`
esquece os dois. Uma variável definida vale mais.

## Códigos de saída

0 feito ou nada a fazer, 1 uso errado, 4 beeval fora do ar, 5 tempo esgotado, 10 um teste
falhou, 11 uma execução não terminou, 12 `BEEVAL_TOKEN` recusado ou revogado.

## Licença

Apache License 2.0. Veja `LICENSE`. O motor que o `beeval executor` baixa do seu servidor do beeval
não faz parte deste pacote e tem licença própria, que o comando mostra antes de o motor rodar
pela primeira vez.
