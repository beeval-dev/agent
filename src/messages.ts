/**
 * What the agent and pipeline commands say, in English or Portuguese. Which of
 * the two is decided in `locale.ts`. Every failure names the way out.
 */
import { languageOf, type Language } from "./locale.js";

/** Exit codes, documented in the README and the quickstart. Stable for scripts. */
export const EXIT = {
  ok: 0,
  usage: 1,
  /** The machine lacks something the agent needs and could not get. */
  machine: 2,
  refused: 3,
  unreachable: 4,
  timeout: 5,
  router: 6,
  testsFailed: 10,
  testsNotRun: 11,
  auth: 12,
} as const;

const en = {
  usage: `The background agent, and the server's tests from a pipeline (these run on the server):
  beeval start --server <url> --token <token> --allow <hosts> [--ephemeral] [--wait] [--timeout 120]
               [--capacity 2] [--browsers chromium,firefox,webkit] [--tags <tags>] [--name <name>] [--pin]
  beeval stop | restart | status [--json]
  beeval test list [--tag <suite>] [--json]
  beeval test run [<test id or name>...] [--all] [--tag <suite>] [--wait] [--timeout 1800] [--junit <file>] [--json]
  beeval test stop <run id> | --all
Every option also reads an environment variable: BEEVAL_SERVER, BEEVAL_AGENT_TOKEN,
BEEVAL_AGENT_ALLOW, BEEVAL_AGENT_TAGS, BEEVAL_AGENT_CAPACITY, BEEVAL_AGENT_BROWSERS,
BEEVAL_AGENT_NAME, BEEVAL_TOKEN.`,
  downloading: (browsers: readonly string[]) =>
    `Downloading ${browsers.join(", ")} for the agent. This happens once.`,
  browserFailed: (browsers: readonly string[]) =>
    `${browsers.join(", ")} could not be downloaded. Check the connection; behind a proxy, set HTTPS_PROXY. Then run this again.`,
  unknownBrowser: (name: string, known: readonly string[]) =>
    `"${name}" is not a browser the agent runs. Choose among ${known.join(", ")}.`,
  retired: (flag: string) => `--${flag} is no longer needed and was ignored.`,
  noServer:
    "Say which beeval to connect to: --server https://beeval.example.com/api (or BEEVAL_SERVER).",
  noRegistration: "The first start needs a pipeline token (--token).",
  noAllow:
    "The allowed addresses are empty, so the agent's browsers could open nothing. Give --allow shop.internal,*.corp.example (or BEEVAL_AGENT_ALLOW).",
  unreachable: (server: string) =>
    `${server} did not answer. Check the address; behind a proxy, set HTTPS_PROXY (and NODE_EXTRA_CA_CERTS if it inspects TLS).`,
  refused: (detail: string) =>
    `beeval refused the registration: ${detail} Check the pipeline token.`,
  agentFailed: (detail: string) => `The agent stopped: ${detail}`,
  timeout: (seconds: number, log: string) =>
    `The agent did not connect within ${seconds} s. Its log is at ${log}.`,
  alreadyRunning: "The agent is already running.",
  started: "The agent is running.",
  connected: "The agent is connected to beeval.",
  stopped: "The agent was stopped.",
  notRunning: "No agent is running.",
  status: {
    agent: (state: string) => `Agent: ${state}`,
    connected: (value: boolean | null) =>
      `Connected to beeval: ${value === null ? "unknown" : value ? "yes" : "no"}`,
    sessions: (inUse: number | null, capacity: number | null) =>
      `Sessions in use: ${inUse ?? "?"} of ${capacity ?? "?"}`,
    allow: (hosts: readonly string[]) => `Allowed addresses: ${hosts.join(", ") || "none"}`,
    server: (server: string | null) => `Server: ${server ?? "not set"}`,
    browsers: (names: readonly string[]) => `Browsers: ${names.join(", ")}`,
    android: (versions: readonly string[]) => `Android emulators: ${versions.join(", ")}`,
    ios: (versions: readonly string[]) => `iOS simulators: ${versions.join(", ")}`,
    unavailable: (what: string, why: string) => `${what}: not available. ${why}`,
    what: {
      android: "Android emulators",
      ios: "iOS simulators",
      sandbox: "The browser's sandbox",
    } as Record<string, string>,
    reasons: {
      no_tools:
        "The developer tools are not installed. For Android, install Android Studio; for iOS, install Xcode.",
      no_image:
        "No Android system image is installed. In Android Studio, open the SDK Manager and install one.",
      no_virtualization:
        "Virtualization is not available on this machine. Turn it on in the firmware settings; most rented virtual machines do not offer it.",
      no_java:
        "Java was not found. Install Android Studio, or set JAVA_HOME to a Java 17 or newer.",
      no_memory: "This machine has less than 5 GB of memory free, which one emulator needs.",
      no_runtime:
        "No iOS simulator is installed. In Xcode, open Settings > Components and install one.",
      install_failed:
        "The device driver could not be downloaded. Check the connection and restart the agent.",
      no_sandbox:
        "This system does not let a program start one (Ubuntu 23.10 and later turn it off), so pages run without it. To turn it on: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, then restart the agent.",
    } as Record<string, string>,
    states: { running: "running", stopped: "stopped" } as Record<string, string>,
  },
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
  usage: `O agente em segundo plano, e os testes do servidor por uma pipeline (estes rodam no servidor):
  beeval start --server <url> --token <token> --allow <hosts> [--ephemeral] [--wait] [--timeout 120]
               [--capacity 2] [--browsers chromium,firefox,webkit] [--tags <etiquetas>] [--name <nome>] [--pin]
  beeval stop | restart | status [--json]
  beeval test list [--tag <suíte>] [--json]
  beeval test run [<id ou nome do teste>...] [--all] [--tag <suíte>] [--wait] [--timeout 1800] [--junit <arquivo>] [--json]
  beeval test stop <id da execução> | --all
Toda opção também lê uma variável de ambiente: BEEVAL_SERVER, BEEVAL_AGENT_TOKEN,
BEEVAL_AGENT_ALLOW, BEEVAL_AGENT_TAGS, BEEVAL_AGENT_CAPACITY, BEEVAL_AGENT_BROWSERS,
BEEVAL_AGENT_NAME, BEEVAL_TOKEN.`,
  downloading: (browsers) =>
    `Baixando ${browsers.join(", ")} para o agente. Isso acontece uma vez.`,
  browserFailed: (browsers) =>
    `Não foi possível baixar ${browsers.join(", ")}. Confira a conexão; atrás de um proxy, defina HTTPS_PROXY. Depois rode de novo.`,
  unknownBrowser: (name, known) =>
    `"${name}" não é um navegador que o agente roda. Escolha entre ${known.join(", ")}.`,
  retired: (flag) => `--${flag} não é mais necessária e foi ignorada.`,
  noServer:
    "Diga a qual beeval conectar: --server https://beeval.exemplo.com/api (ou BEEVAL_SERVER).",
  noRegistration: "O primeiro start precisa de um token de pipeline (--token).",
  noAllow:
    "Os endereços liberados estão vazios, então os navegadores do agente não abririam nada. Passe --allow loja.interna,*.corp.exemplo (ou BEEVAL_AGENT_ALLOW).",
  unreachable: (server) =>
    `${server} não respondeu. Confira o endereço; atrás de um proxy, defina HTTPS_PROXY (e NODE_EXTRA_CA_CERTS se ele inspeciona TLS).`,
  refused: (detail) => `O beeval recusou o registro: ${detail} Confira o token de pipeline.`,
  agentFailed: (detail) => `O agente parou: ${detail}`,
  timeout: (seconds, log) => `O agente não se conectou em ${seconds} s. O log dele está em ${log}.`,
  alreadyRunning: "O agente já está rodando.",
  started: "O agente está rodando.",
  connected: "O agente está conectado ao beeval.",
  stopped: "O agente foi parado.",
  notRunning: "Nenhum agente está rodando.",
  status: {
    agent: (state) => `Agente: ${state}`,
    connected: (value) =>
      `Conectado ao beeval: ${value === null ? "desconhecido" : value ? "sim" : "não"}`,
    sessions: (inUse, capacity) => `Sessões em uso: ${inUse ?? "?"} de ${capacity ?? "?"}`,
    allow: (hosts) => `Endereços liberados: ${hosts.join(", ") || "nenhum"}`,
    server: (server) => `Servidor: ${server ?? "não definido"}`,
    browsers: (names) => `Navegadores: ${names.join(", ")}`,
    android: (versions) => `Emuladores Android: ${versions.join(", ")}`,
    ios: (versions) => `Simuladores iOS: ${versions.join(", ")}`,
    unavailable: (what, why) => `${what}: indisponível. ${why}`,
    what: {
      android: "Emuladores Android",
      ios: "Simuladores iOS",
      sandbox: "O sandbox do navegador",
    },
    reasons: {
      no_tools:
        "As ferramentas de desenvolvimento não estão instaladas. Para Android, instale o Android Studio; para iOS, instale o Xcode.",
      no_image:
        "Nenhuma imagem de sistema Android está instalada. No Android Studio, abra o SDK Manager e instale uma.",
      no_virtualization:
        "A virtualização não está disponível nesta máquina. Ative-a nas configurações de firmware; a maioria das máquinas virtuais alugadas não a oferece.",
      no_java:
        "O Java não foi encontrado. Instale o Android Studio, ou aponte JAVA_HOME para um Java 17 ou mais novo.",
      no_memory: "Esta máquina tem menos de 5 GB de memória livre, o que um emulador precisa.",
      no_runtime:
        "Nenhum simulador iOS está instalado. No Xcode, abra Settings > Components e instale um.",
      install_failed:
        "Não foi possível baixar o driver de dispositivos. Confira a conexão e reinicie o agente.",
      no_sandbox:
        "Este sistema não deixa um programa criar um (o Ubuntu 23.10 e posteriores desligam), então as páginas rodam sem ele. Para ligar: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, e reinicie o agente.",
    },
    states: { running: "rodando", stopped: "parado" },
  },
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
