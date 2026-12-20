# @beeval/agent

Em português: [README.pt-BR.md](README.pt-BR.md).

The `beeval` command runs a beeval agent on your machine and drives a project's tests from
a CI pipeline. Needs Node.js 22+ on Windows, macOS or Linux, and nothing else.

## Run an agent

```sh
export BEEVAL_TOKEN=<agent token>
npx @beeval/agent executor
```

The agent takes the work people ask for in beeval and runs it in this machine's browsers.
It downloads the browsers its token was given into your user folders, with no
administrator: Firefox (Playwright's build) and Chrome for Testing. Edge is the one
already installed; the agent never installs it. A browser it cannot get or start is
reported as unavailable, and the agent takes no work that asks for it.

With a CI/CD token, `beeval executor --once` takes one job, or none, and ends. The full
reference is in the user manual, [beeval.dev/manual/command-line](https://beeval.dev/manual/command-line).

## The server's tests, from a pipeline

```sh
export BEEVAL_TOKEN=<CI/CD token>
npx @beeval/agent test run --all --wait --junit beeval-results.xml
```

`beeval test list` lists the tests kept on the server, and `beeval test stop` stops a run.

## Inputs

Every flag has a variable; the flag wins. In a pipeline these commands never prompt.

| Flag       | Variable                             |                                                                     |
| ---------- | ------------------------------------ | ------------------------------------------------------------------- |
| `--server` | `BEEVAL_SERVER`                      | optional: another beeval server, default `https://beeval.dev/api`   |
|            | `BEEVAL_TOKEN`                       | the agent or CI/CD token (secret)                                   |
|            | `BEEVAL_SERVER_KEY`                  | optional: the key of a server behind deployment protection (secret) |
| `--lang`   | `BEEVAL_LANG`                        | `en` or `pt`; default: your system's language                       |
|            | `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS` | a proxy, and its authority if it inspects TLS                       |

`beeval login [--server <url>]` keeps the server and the token for you, and
`beeval logout` forgets them. A variable that is set wins.

## Exit codes

0 done or nothing to do, 1 usage, 4 beeval unreachable, 5 timeout, 10 a test failed, 11 a
run did not finish, 12 `BEEVAL_TOKEN` refused or revoked.

## License

Apache License 2.0. See `LICENSE`. The engine that `beeval executor` downloads from your beeval
server is not part of this package and has a licence of its own, which the command shows
before the engine first runs.
