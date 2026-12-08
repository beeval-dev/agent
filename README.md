# @beeval/agent

Em português: [README.pt-BR.md](README.pt-BR.md).

The `beeval` command runs a beeval agent on your machine and drives a project's tests from
a CI pipeline. Needs Node.js 22+ on Windows, macOS or Linux, and nothing else.

## Run an agent

```sh
export BEEVAL_TOKEN=<agent token>
npx @beeval/agent executor --server https://beeval.example.com/api
```

The agent takes the work people ask for in beeval and runs it in this machine's browsers.
It downloads the browsers its token was given into your user folders, with no
administrator: Firefox (Playwright's build) and Chrome for Testing. Edge is the one
already installed; the agent never installs it. A browser it cannot get or start is
reported as unavailable, and the agent takes no work that asks for it.

With a CI/CD token, `beeval executor --once` takes one job, or none, and ends. The full
reference is in the user manual, [command-line.md](../../docs/manual/en/command-line.md).

## The background agent, and the server's tests

```sh
npx @beeval/agent start --server https://beeval.example.com/api --token <token> --allow 'shop.internal,*.corp.example'
npx @beeval/agent status [--json]
npx @beeval/agent restart
npx @beeval/agent stop
```

The agent is a background process of this machine. For each session it opens a browser
with no window, which may reach only the addresses of `--allow`. `status` says what the
machine runs and, in one line each, what it lacks.
The full reference is in the user manual, [agents.md](../../docs/manual/en/agents.md) and
[command-line.md](../../docs/manual/en/command-line.md).

From a pipeline:

```sh
npx @beeval/agent start --ephemeral --wait --server https://beeval.example.com/api --allow 'shop.internal'
npx @beeval/agent test run --all --wait --junit beeval-results.xml --server https://beeval.example.com/api
npx @beeval/agent stop
```

## Inputs

Every flag has a variable; the flag wins. These commands never prompt.

| Flag                  | Variable                                    |                                                                |
| --------------------- | ------------------------------------------- | -------------------------------------------------------------- |
| `--server`            | `BEEVAL_SERVER`                             | beeval's API address                                           |
| `--token`             | `BEEVAL_AGENT_TOKEN`                        | reusable token for pipelines (secret)                          |
| `--allow`             | `BEEVAL_AGENT_ALLOW`                        | hosts the browsers may open; required                          |
| `--tags`              | `BEEVAL_AGENT_TAGS`                         | custom tags                                                    |
| `--capacity`          | `BEEVAL_AGENT_CAPACITY`                     | web sessions at once, default 2                                |
| `--browsers`          | `BEEVAL_AGENT_BROWSERS`                     | `chromium`, `firefox`, `webkit`; default `chromium`            |
| `--pin`               | `BEEVAL_AGENT_PIN`                          | keep this version; the agent does not update itself            |
| `--name`              | `BEEVAL_AGENT_NAME`                         | default: the host name, or `ci-<host>-<random>` when ephemeral |
| `--ephemeral`         | `BEEVAL_AGENT_EPHEMERAL`                    | leave the agent list when stopped                              |
| `--wait`, `--timeout` | `BEEVAL_AGENT_WAIT`, `BEEVAL_AGENT_TIMEOUT` | return once connected                                          |
|                       | `BEEVAL_TOKEN`                              | the token of `executor` and `test` commands (secret)           |
|                       | `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`        | a proxy, and its authority if it inspects TLS                  |

State lives in `$XDG_CONFIG_HOME/beeval-agent` (on Windows, `%APPDATA%\beeval-agent`; or
`BEEVAL_AGENT_HOME`), files 0600 where the system has permission bits. The one-time code and
the pipeline token are never written there; the credential beeval answers is, in a file of
its own. The agent's log is `agent.log` in the same folder.

The command speaks English or Portuguese after your system. `--lang en` or `--lang pt`, or
`BEEVAL_LANG`, choose one.

## Exit codes

0 done or nothing to do, 1 usage, 2 the machine lacks something the agent could not get, 3 registration
refused, 4 beeval unreachable, 5 timeout, 6 the agent stopped, 10 a test failed, 11 a run
did not finish, 12 `BEEVAL_TOKEN` refused or revoked.

## License

Apache License 2.0. See `LICENSE`. The engine that `beeval executor` downloads from your beeval
server is not part of this package and has a licence of its own, which the command shows
before the engine first runs.
