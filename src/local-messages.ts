/**
 * Feature 012, FR-031. Every sentence of the commands that run the engine on
 * this machine, in English and in Portuguese. The Portuguese dictionary is typed against the English one, so a
 * sentence missing there does not compile, and a test checks that none was left
 * in the other language.
 *
 * Nothing here says how the engine reads a page, which model answers or what it
 * is asked (FR-034).
 */
import type { Language } from "./locale.js";

const en = {
  /** The part of the usage that runs the engine on this machine. */
  usage: `Run an agent on this machine:
  beeval executor [options]   Take the work asked for in beeval and run it in this machine's browsers.
  beeval accept-license       Accept the engine's licence on this machine.
  beeval login [--server <url>] Keep the server and a token for this user; the token is asked for.
  beeval logout               Forget them.
Options of executor:
  --server <url>          The beeval server, https://beeval.dev/api unless set (BEEVAL_SERVER)
  --once                  Take one job, or none, and end
  --background            Run in the background, kept running and updated by itself
  --stop                  Stop the agent running in the background
  --results <folder>      Where the results go (./beeval-results, BEEVAL_RESULTS)
  --headed                Show the browser window
  --lang <en|pt>          The language of this command (BEEVAL_LANG)
  --accept-license        Accept the engine's licence without being asked (BEEVAL_ACCEPT_LICENSE=1)
The token, of an agent or of CI/CD, is read from BEEVAL_TOKEN, never from an option.
Without them, executor uses what beeval login kept. A variable that is set wins.`,
  needsValue: (flag: string) => `--${flag} needs a value.`,
  unknownOption: (flag: string) => `There is no option --${flag} for this command.`,

  noServer:
    "The server address is not valid. Give it as https://host/api, as https://beeval.dev/api.",
  yes: ["y", "yes"],

  notFinished: {
    unauthorized: "the server refused BEEVAL_TOKEN: it is unknown or was revoked",
    unreachable: "the beeval server did not answer",
  },
  browserMissing:
    "The browser the engine drives is not installed on this machine. Install it with: npx playwright install chromium",
  engineDownloaded: (version: string) => `Engine ${version} downloaded.`,
  background: (log: string) =>
    `The agent runs in the background. What it says goes to ${log}. To stop it: npx @beeval/agent executor --stop`,
  alreadyBackground: (pid: number) =>
    `An agent already runs in the background (process ${pid}). To start another, stop it first: npx @beeval/agent executor --stop`,
  stoppedBackground: "The agent in the background was stopped.",
  noBackground: "No agent runs in the background.",
  updating: (from: string, to: string) =>
    `Agent ${to} is out (this one is ${from}). Restarting with it; the work goes on by itself.`,

  license: {
    summary: `The engine that runs your cases on this machine is proprietary software of beeval.
You may use it with your beeval account. You may not copy, modify, redistribute or
reverse engineer it, except where the law does not let a licence forbid that.`,
    readAt: (file: string) => `The full licence is in ${file}`,
    ask: "Do you accept the licence? [y/N] ",
    accepted: "Licence accepted on this machine.",
    refused: "The licence was not accepted. Nothing was run.",
    cannotAsk:
      "The engine's licence was not accepted on this machine and there is no terminal to ask in. Add --accept-license, or set BEEVAL_ACCEPT_LICENSE=1, after reading it.",
  },

  executor: {
    waiting: "Waiting for work. Ctrl+C stops.",
    started: (title: string) => `Exploring "${title}".`,
    signIn: (host: string) =>
      `The site asks for a sign-in at ${host}. Sign in, in the window that opened, within 5 minutes; the work goes on by itself.`,
    signInOwn: (host: string) =>
      `The case asks you to sign in to ${host} with your own account. Sign in, in the window that opened, and close the window when you are in; the work goes on by itself.`,
    signedIn: "Signed in. The session is kept on this machine, for the next jobs on this site.",
    notSignedIn: (host: string) =>
      `The site asks for a sign-in at ${host}, and nobody signed in. Run the agent in a terminal, without --once, and ask for the work again.`,
    running: (title: string) => `Running "${title}".`,
    reviewing: "Reviewing the usability of the screens a case reached.",
    reviewed: "The usability review finished; the console shows it.",
    repairing: (title: string) => `Diagnosing and repairing "${title}".`,
    finished: (title: string) => `"${title}" finished; the console shows the result.`,
    failed: (title: string) => `"${title}" could not be run; the console shows it as interrupted.`,
    lost: (title: string) =>
      `"${title}" was handed to another executor or stopped; nothing more was sent.`,
    stopped: "Stopped.",
    noToken:
      "Set BEEVAL_TOKEN to an agent token (Settings > Agents) or a CI/CD token (Settings > Integrations).",
    unknownToken: "The server refused BEEVAL_TOKEN: it is unknown.",
    revokedToken:
      "BEEVAL_TOKEN no longer works: this agent or its token was revoked, the token expired, or whoever it belongs to left the organization. This agent takes no more work. Issue another token in beeval.",
    preparing: (browser: string) => `Preparing ${browser}.`,
    browserReady: (browser: string) => `${browser} is ready.`,
    browserUnavailable: (browser: string) =>
      `${browser} could not be downloaded or started, so this agent takes no work that asks for it. Check the connection (behind a proxy, set HTTPS_PROXY) and restart the agent.`,
    edgeMissing:
      "Microsoft Edge is not installed on this machine, so this agent takes no work that asks for Edge. Install Edge and restart the agent.",
    unpackFailed: (browser: string, tool: string) =>
      `${browser} was downloaded, but ${tool} could not unpack it, so this agent takes no work that asks for ${browser}. Check that ${tool} is installed and works, then restart the agent.`,
    detail: (text: string) => `  Detail: ${text}`,
  },
  login: {
    ask: "Token (it is not shown as you type): ",
    noArgument:
      "beeval login takes no token on the command line, where the shell would keep it. Run beeval login and paste the token when asked.",
    noToken: "No token was given. Run beeval login again and paste the token.",
    saved: (server: string, file: string) =>
      `Signed in to ${server}. The token is kept in ${file}, readable by you alone.`,
    removed: (file: string) => `Signed out. ${file} was removed.`,
    nothing: "Nothing was kept on this machine.",
  },
};

export type LocalMessages = typeof en;

const pt: LocalMessages = {
  usage: `Rodar um agente nesta máquina:
  beeval executor [opções]    Pega o trabalho pedido no beeval e roda nos navegadores desta máquina.
  beeval accept-license       Aceita a licença do motor nesta máquina.
  beeval login [--server <url>] Guarda o servidor e um token para este usuário; o token é pedido.
  beeval logout               Esquece os dois.
Opções do executor:
  --server <url>          O servidor do beeval, https://beeval.dev/api se não for informado (BEEVAL_SERVER)
  --once                  Pega um trabalho, ou nenhum, e termina
  --background            Roda em segundo plano, mantido no ar e atualizado sozinho
  --stop                  Para o agente que roda em segundo plano
  --results <pasta>       Onde os resultados ficam (./beeval-results, BEEVAL_RESULTS)
  --headed                Mostra a janela do navegador
  --lang <en|pt>          O idioma deste comando (BEEVAL_LANG)
  --accept-license        Aceita a licença do motor sem perguntar (BEEVAL_ACCEPT_LICENSE=1)
O token, de agente ou de CI/CD, é lido de BEEVAL_TOKEN, nunca de uma opção.
Sem elas, o executor usa o que o beeval login guardou. Uma variável definida vale mais.`,
  needsValue: (flag) => `--${flag} precisa de um valor.`,
  unknownOption: (flag) => `Este comando não tem a opção --${flag}.`,

  noServer:
    "O endereço do servidor não é válido. Informe como https://host/api, como https://beeval.dev/api.",
  yes: ["s", "sim", "y", "yes"],

  notFinished: {
    unauthorized: "o servidor recusou o BEEVAL_TOKEN: ele é desconhecido ou foi revogado",
    unreachable: "o servidor do beeval não respondeu",
  },
  browserMissing:
    "O navegador que o motor dirige não está instalado nesta máquina. Instale com: npx playwright install chromium",
  engineDownloaded: (version) => `Motor ${version} baixado.`,
  background: (log) =>
    `O agente roda em segundo plano. O que ele diz vai para ${log}. Para parar: npx @beeval/agent executor --stop`,
  alreadyBackground: (pid) =>
    `Já há um agente em segundo plano (processo ${pid}). Para iniciar outro, pare este antes: npx @beeval/agent executor --stop`,
  stoppedBackground: "O agente em segundo plano foi parado.",
  noBackground: "Nenhum agente roda em segundo plano.",
  updating: (from, to) =>
    `Saiu o agente ${to} (este é o ${from}). Reiniciando com ele; o trabalho continua sozinho.`,

  license: {
    summary: `O motor que roda seus casos nesta máquina é software proprietário do beeval.
Você pode usá-lo com a sua conta do beeval. Não pode copiar, modificar, redistribuir nem
fazer engenharia reversa dele, salvo onde a lei não deixa uma licença proibir isso.`,
    readAt: (file) => `A licença completa está em ${file}`,
    ask: "Você aceita a licença? [s/N] ",
    accepted: "Licença aceita nesta máquina.",
    refused: "A licença não foi aceita. Nada foi rodado.",
    cannotAsk:
      "A licença do motor não foi aceita nesta máquina e não há terminal onde perguntar. Acrescente --accept-license, ou defina BEEVAL_ACCEPT_LICENSE=1, depois de lê-la.",
  },

  executor: {
    waiting: "Aguardando trabalho. Ctrl+C para.",
    started: (title) => `Explorando "${title}".`,
    signIn: (host) =>
      `O site pede um login em ${host}. Entre, na janela que abriu, em até 5 minutos; o trabalho continua sozinho.`,
    signInOwn: (host) =>
      `O caso pede que você entre em ${host} com a sua própria conta. Entre, na janela que abriu, e feche a janela quando estiver dentro; o trabalho continua sozinho.`,
    signedIn:
      "Login feito. A sessão fica guardada nesta máquina, para os próximos trabalhos neste site.",
    notSignedIn: (host) =>
      `O site pede um login em ${host}, e ninguém entrou. Rode o agente num terminal, sem --once, e peça o trabalho de novo.`,
    running: (title) => `Rodando "${title}".`,
    reviewing: "Revisando a usabilidade das telas que um caso alcançou.",
    reviewed: "A revisão de usabilidade terminou; o console mostra.",
    repairing: (title) => `Diagnosticando e reparando "${title}".`,
    finished: (title) => `"${title}" terminou; o console mostra o resultado.`,
    failed: (title) => `"${title}" não pôde rodar; o console mostra como interrompida.`,
    lost: (title) => `"${title}" foi entregue a outro executor ou parada; nada mais foi enviado.`,
    stopped: "Parado.",
    noToken:
      "Defina BEEVAL_TOKEN com um token de agente (Configurações > Agentes) ou um token de CI/CD (Configurações > Integrações).",
    unknownToken: "O servidor recusou o BEEVAL_TOKEN: ele é desconhecido.",
    revokedToken:
      "O BEEVAL_TOKEN deixou de funcionar: este agente ou o token dele foi revogado, o token venceu ou o dono saiu da organização. Este agente não pega mais trabalho. Emita outro token no beeval.",
    preparing: (browser) => `Preparando o ${browser}.`,
    browserReady: (browser) => `O ${browser} está pronto.`,
    browserUnavailable: (browser) =>
      `Não foi possível baixar ou abrir o ${browser}, então este agente não pega trabalho que peça por ele. Confira a conexão (atrás de um proxy, defina HTTPS_PROXY) e reinicie o agente.`,
    edgeMissing:
      "O Microsoft Edge não está instalado nesta máquina, então este agente não pega trabalho que peça o Edge. Instale o Edge e reinicie o agente.",
    unpackFailed: (browser, tool) =>
      `O ${browser} foi baixado, mas o ${tool} não conseguiu desempacotá-lo, então este agente não pega trabalho que peça o ${browser}. Confira se o ${tool} está instalado e funciona, e reinicie o agente.`,
    detail: (text) => `  Detalhe: ${text}`,
  },
  login: {
    ask: "Token (ele não aparece enquanto você digita): ",
    noArgument:
      "O beeval login não recebe o token na linha de comando, onde o shell o guardaria. Rode beeval login e cole o token quando for pedido.",
    noToken: "Nenhum token foi dado. Rode beeval login de novo e cole o token.",
    saved: (server, file) =>
      `Conectado a ${server}. O token fica em ${file}, que só você pode ler.`,
    removed: (file) => `Desconectado. ${file} foi apagado.`,
    nothing: "Nada estava guardado nesta máquina.",
  },
};

export function localMessages(language: Language): LocalMessages {
  return language === "pt" ? pt : en;
}

/** Both dictionaries, for the test that compares them. */
export const LOCAL_DICTIONARIES = { en, pt } as const;
