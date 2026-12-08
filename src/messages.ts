/**
 * What the pipeline commands say, in English or Portuguese. Which of
 * the two is decided in `locale.ts`. Every failure names the way out.
 */
import { languageOf, type Language } from "./locale.js";

/** Exit codes, documented in the README and the quickstart. Stable for scripts. */
export const EXIT = {
  ok: 0,
  usage: 1,
  unreachable: 4,
  timeout: 5,
  testsFailed: 10,
  testsNotRun: 11,
  auth: 12,
} as const;

const en = {
  usage: `The server's tests from a pipeline (these run on the server):
  beeval test list [--tag <suite>] [--json]
  beeval test run [<test id or name>...] [--all] [--tag <suite>] [--wait] [--timeout 1800] [--junit <file>] [--json]
  beeval test stop <run id> | --all
The token is read from BEEVAL_TOKEN; --server also reads BEEVAL_SERVER.`,
  unreachable: (server: string) =>
    `${server} did not answer. Check the address; behind a proxy, set HTTPS_PROXY (and NODE_EXTRA_CA_CERTS if it inspects TLS).`,
  noTestToken: "Set BEEVAL_TOKEN to a token of the project (Settings > Integrations > Tokens).",
  authRefused: "beeval refused BEEVAL_TOKEN: it is unknown or was revoked.",
  noTests: "No test matches.",
  started_runs: (n: number) => `${n} ${n === 1 ? "run" : "runs"} started.`,
  summary: (passed: number, failed: number, other: number) =>
    `${passed} passed, ${failed} failed, ${other} did not finish.`,
  runsTimeout: (seconds: number) => `Runs were still going after ${seconds} s.`,
  stoppedRuns: (n: number) => `${n} ${n === 1 ? "run" : "runs"} asked to stop.`,
  junit: (file: string) => `JUnit report written to ${file}.`,
};

export type Messages = typeof en;

const pt: Messages = {
  usage: `Os testes do servidor por uma pipeline (eles rodam no servidor):
  beeval test list [--tag <suíte>] [--json]
  beeval test run [<id ou nome do teste>...] [--all] [--tag <suíte>] [--wait] [--timeout 1800] [--junit <arquivo>] [--json]
  beeval test stop <id da execução> | --all
O token vem de BEEVAL_TOKEN; --server também lê BEEVAL_SERVER.`,
  unreachable: (server) =>
    `${server} não respondeu. Confira o endereço; atrás de um proxy, defina HTTPS_PROXY (e NODE_EXTRA_CA_CERTS se ele inspeciona TLS).`,
  noTestToken:
    "Defina BEEVAL_TOKEN com um token do projeto (Configurações > Integrações > Tokens).",
  authRefused: "O beeval recusou o BEEVAL_TOKEN: ele é desconhecido ou foi revogado.",
  noTests: "Nenhum teste corresponde.",
  started_runs: (n) => `${n} ${n === 1 ? "execução iniciada" : "execuções iniciadas"}.`,
  summary: (passed, failed, other) =>
    `${passed} ${passed === 1 ? "passou" : "passaram"}, ${failed} ${failed === 1 ? "falhou" : "falharam"}, ${other} não ${other === 1 ? "terminou" : "terminaram"}.`,
  runsTimeout: (seconds) => `Ainda havia execuções em andamento depois de ${seconds} s.`,
  stoppedRuns: (n) =>
    `${n} ${n === 1 ? "execução recebeu" : "execuções receberam"} o pedido de parar.`,
  junit: (file) => `Relatório JUnit gravado em ${file}.`,
};

export function messagesIn(language: Language): Messages {
  return language === "pt" ? pt : en;
}

/** The messages for an environment, with no `--lang` given. */
export function messagesFor(env: Readonly<Record<string, string | undefined>>): Messages {
  return messagesIn(languageOf(undefined, env));
}

/** Both dictionaries, for the test that compares them. */
export const DICTIONARIES = { en, pt } as const;
