// Vox sur le téléphone : maintenir pour parler, relâcher pour envoyer.
//
// Gestes du bouton :
//   appui long        parle tant que le doigt reste posé ;
//   glisser vers le haut  bascule dictée ⇄ consigne pendant l'appui ;
//   appui bref        écoute libre, un nouvel appui envoie.
//
// Ouverture « optimiste » : le dernier état connu de l'ordinateur s'affiche
// tout de suite et le bouton répond avant même que la connexion soit établie ;
// ce qui est dit part dès qu'elle l'est.

import { Link } from "./link.js?v=1.5.0";
import { Mic, encodedSupported, micPermission } from "./mic.js?v=1.5.0";
import {
  cachedComputer,
  forgetPairing,
  loadPairing,
  pairingFromText,
  quickDeviceName,
  refreshDeviceName,
  rememberComputer,
  usePairing,
} from "./pairing.js";
import { Scanner } from "./scanner.js";

const VERSION = "1.5.0";
const OPTIMISTIC_MS = 3000;
const MIC_KEY = "vox.micAllowed";
const TAP_MS = 280;
const SWIPE_PX = 56;
const WORK_TIMEOUT_MS = 60000;
// Envoi : sans progrès pendant ce temps, le réseau ne passe plus.
const SEND_STALL_MS = 30000;
// Au-delà de ce retard (en secondes d'audio), on montre que le réseau peine.
const SLOW_SECONDS = 2;
// Débit de chaque format : Opus (webm) et AAC (mp4) sont 4 à 5 fois plus
// légers que le µ-law, qui l'est deux fois plus que le PCM brut.
const BYTES_PER_SECOND = { webm: 3000, mp4: 4000, mulaw: 16000, pcm16: 32000 };
const COMPRESSED = new Set(["webm", "mp4"]);
const LEVEL_EVERY_MS = 200;
// Le relais accuse réception de l'audio (`ack`). Sans accusé pendant ce temps
// alors qu'il reste à envoyer, la connexion est figée : la prise entière est
// renvoyée sur une connexion neuve (elle est gardée sur le téléphone).
const ACK_STALL_MS = 6000;
const MAX_ATTEMPTS = 3;

const $ = (selector) => document.querySelector(selector);
const body = document.body;
const ui = {
  talk: $("#talk"),
  bars: [...document.querySelectorAll(".bars i")],
  hint: $("#hint"),
  cancel: $("#cancel"),
  cue: $("#cue-text"),
  transcript: $("#transcript"),
  actions: $("#actions"),
  modes: [...document.querySelectorAll(".modes button")],
  deviceName: $("#device-name"),
  deviceStatus: $("#device-status"),
  connectionBanner: $("#connection-banner"),
  connectionDetail: $("#connection-detail"),
  connectionRetry: $("#connection-retry"),
  sheetRetry: $("#sheet-retry"),
  menu: $("#menu-button"),
  sheet: $("#sheet"),
  sheetDevice: $("#sheet-device"),
  sheetInstall: $("#sheet-install"),
  sheetInstallNote: $("#sheet-install-note"),
  sheetUnpair: $("#sheet-unpair"),
  sheetUnpairLabel: $("#sheet-unpair-label"),
  sheetMeta: $("#sheet-meta"),
  banner: $("#install-banner"),
  bannerText: $("#install-text"),
  bannerAction: $("#install-action"),
  bannerClose: $("#install-close"),
  welcomeLead: $("#welcome-lead"),
  scan: $("#scan"),
  scanVideo: $("#scan-video"),
  scanHint: $("#scan-hint"),
  scanClose: $("#scan-close"),
  scanPaste: $("#scan-paste"),
  scanInput: $("#scan-input"),
  scanPasteToggle: $("#scan-paste-toggle"),
};

const LABELS = {
  dictation: "Dictée",
  instruction: "Consigne",
};

const WORKING = {
  transcribing: "Transcription…",
  rewording: "Mise au propre…",
  instructing: "Rédaction…",
};

const state = {
  baseMode: "dictation", // choisi avec le sélecteur
  mode: "dictation", // mode de la prise en cours
  phase: "idle",
  capture: null,
  micAllowed: localStorage.getItem(MIC_KEY) === "1",
  link: null,
  mic: null,
  scanner: null,
  // Dernier état connu de l'ordinateur, affiché tant que la connexion s'établit.
  optimistic: null,
  timers: { hint: 0, work: 0, clock: 0, unpair: 0, optimistic: 0, scan: 0, send: 0 },
  // Formats audio que l'ordinateur sait lire (message `caps`), et celui de la
  // dernière prise : µ-law est deux fois plus léger que le PCM brut.
  codecs: [],
  codec: "pcm16",
  // La fin de prise est partie du bouton mais pas encore du téléphone.
  sending: false,
  lastStatus: "",
  // Prise en cours ou dernière prise : tout son audio, pour pouvoir la renvoyer.
  take: null,
  // Le relais envoie des accusés de réception (sinon : ancien relais).
  acks: false,
  installPrompt: null,
  wakeLock: null,
};

// ---------------------------------------------------------------------
// Journal de diagnostic : les étapes d'une prise, avec l'heure du téléphone,
// journalisées par le relais (jamais le son ni le texte). Ce qui ne peut pas
// partir tout de suite attend la prochaine connexion.
// ---------------------------------------------------------------------
const pendingTraces = [];

function trace(e, extra = {}) {
  const link = state.link;
  const payload = { t: "trace", e, at: Date.now(), phase: state.phase, link: link?.debugState, ...extra };
  if (link && pendingTraces.length === 0 && link.sendTrace(payload)) return;
  pendingTraces.push(payload);
  if (pendingTraces.length > 40) pendingTraces.shift();
  flushTraces();
}

function flushTraces() {
  while (pendingTraces.length && state.link?.sendTrace(pendingTraces[0])) pendingTraces.shift();
}

// ---------------------------------------------------------------------
// Affichage
// ---------------------------------------------------------------------
function setPhase(phase, hint, { quietAfter = 0 } = {}) {
  state.phase = phase;
  body.dataset.phase = phase;
  setHint(hint ?? idleHint());
  clearTimeout(state.timers.hint);
  if (quietAfter) {
    state.timers.hint = setTimeout(() => {
      if (state.phase === phase) {
        if (phase === "error") setPhase(restingPhase());
        else setHint(idleHint(), true);
      }
    }, quietAfter);
  }
}

function setHint(text, quiet = false) {
  ui.hint.textContent = text;
  ui.hint.classList.toggle("is-quiet", quiet);
}

// Parler est possible si l'ordinateur est joignable, ou s'il l'était à la
// dernière connexion et que celle-ci est en train de se rétablir.
function canTalk() {
  const link = state.link;
  if (!link) return false;
  return link.online || Boolean(state.optimistic?.online && link.pending);
}

function restingPhase() {
  return canTalk() ? "idle" : "offline";
}

function idleHint() {
  const link = state.link;
  if (!link || (!link.ready && !state.optimistic)) return "Connexion…";
  if (!canTalk()) return "Ouvre Vox sur ton ordinateur";
  if (!state.micAllowed) return "Touche pour activer le micro";
  return "Maintiens pour parler";
}

function settle() {
  if (state.capture || state.sending) return;
  // Une erreur reste lisible jusqu'à son effacement programmé (setPhase).
  if (state.phase === "error") return;
  if (["working", "done", "review", "error"].includes(state.phase) && canTalk()) {
    if (state.phase !== "working") setHint(idleHint(), state.phase === "done");
    return;
  }
  setPhase(restingPhase());
}

function setMode(mode) {
  state.mode = mode;
  body.dataset.mode = mode;
  for (const button of ui.modes) {
    button.setAttribute("aria-checked", String(button.dataset.mode === mode));
  }
  ui.cue.textContent = LABELS[mode === "dictation" ? "instruction" : "dictation"];
}

function showTranscript(text, { pending = false } = {}) {
  const value = (text || "").trim();
  if (!value) return;
  const node = ui.transcript;
  node.textContent = value;
  node.classList.remove("is-empty", "is-new");
  node.classList.toggle("is-pending", pending);
  void node.offsetWidth; // relance l'animation
  node.classList.add("is-new");
  node.scrollTop = node.scrollHeight;
}

function renderLink({ link, computer }) {
  const status = link;
  if (status !== state.lastStatus) {
    state.lastStatus = status;
    trace("link");
  }
  if (link === "offline" || link === "unreachable") endOptimism();
  if (link === "open") {
    endOptimism();
    rememberComputer(computer);
    if (!computer.online) state.codecs = [];
    if (!computer.online && state.capture) {
      // L'ordinateur s'est révélé absent pendant une prise lancée d'avance.
      state.mic.cancel();
      endCapture();
      setMode(state.baseMode);
    }
  } else if (link === "connecting" && state.optimistic) {
    // Reconnexion en cours : on garde l'affichage du dernier état connu.
    computer = state.optimistic;
    link = computer.online ? "open" : link;
  }
  body.dataset.link = link === "open" && computer.online ? "online" : link === "open" ? "away" : link;
  ui.deviceName.textContent = computer.name || "Ordinateur";
  ui.sheetDevice.textContent = computer.name || "l’ordinateur";
  ui.deviceStatus.textContent =
    link === "open" ? (computer.online ? "Connecté" : "PC hors ligne")
      : link === "offline" ? "Pas de réseau"
      : link === "unreachable" ? "Relais injoignable" : "Connexion…";
  ui.connectionBanner.hidden = link === "open" && computer.online;
  ui.connectionRetry.disabled = status === "connecting";
  ui.connectionRetry.textContent = status === "connecting" ? "Connexion…" : "Réessayer";
  ui.connectionDetail.textContent = {
    offline: "Vérifie le Wi-Fi ou les données mobiles.",
    unreachable: "Le téléphone ne joint pas le relais Vox.",
    connecting: "Recherche de ton ordinateur…",
    open: computer.online ? "" : "Le relais répond, mais ne voit pas ton PC. Vérifie que Vox y est ouvert.",
  }[status];
  settle();
}

function retryConnection() {
  if (state.capture || state.phase === "working") {
    closeSheet();
    setHint("Attends la fin de la dictée pour relancer la connexion.");
    return;
  }
  if (!ui.sheet.hidden) closeSheet();
  endOptimism();
  state.link?.reconnect();
}

function beginOptimism() {
  const known = state.optimistic ?? cachedComputer();
  if (!known || state.link?.ready) return;
  state.optimistic = known;
  clearTimeout(state.timers.optimistic);
  state.timers.optimistic = setTimeout(() => {
    // La connexion traîne : on dit la vérité plutôt que de faire attendre.
    endOptimism();
    renderLink({ link: "connecting", computer: state.link.computer });
  }, OPTIMISTIC_MS);
}

function endOptimism() {
  clearTimeout(state.timers.optimistic);
  state.optimistic = null;
}

function vibrate(pattern) {
  navigator.vibrate?.(pattern);
}

function renderLevel(level) {
  body.style.setProperty("--level", level.toFixed(3));
  const weights = [0.55, 0.82, 1, 0.8, 0.6];
  ui.bars.forEach((bar, index) => {
    const jitter = 0.8 + Math.random() * 0.4;
    const value = Math.min(1, 0.26 + level * weights[index] * jitter);
    bar.style.setProperty("--bar", value.toFixed(3));
  });
}

function startClock(capture) {
  clearInterval(state.timers.clock);
  state.timers.clock = setInterval(() => {
    if (state.capture !== capture) return clearInterval(state.timers.clock);
    const seconds = Math.floor((performance.now() - capture.startedAt) / 1000);
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    watchCapture();
    const take = state.take;
    const slow = take?.broken
      ? " · réseau coupé, envoi à la fin"
      : backlogBytes() > SLOW_SECONDS * BYTES_PER_SECOND[state.codec]
        ? " · réseau lent"
        : "";
    setHint(capture.latched ? `Touche pour envoyer · ${clock}${slow}` : `J’écoute · ${clock}${slow}`);
  }, 500);
}

async function holdScreen(on) {
  try {
    if (on && !state.wakeLock && navigator.wakeLock) {
      state.wakeLock = await navigator.wakeLock.request("screen");
    } else if (!on && state.wakeLock) {
      await state.wakeLock.release();
      state.wakeLock = null;
    }
  } catch {
    state.wakeLock = null;
  }
}

// ---------------------------------------------------------------------
// Prise de parole
// ---------------------------------------------------------------------
function onPointerDown(event) {
  event.preventDefault();
  const current = state.capture;
  if (current) {
    if (current.latched) finish();
    return;
  }
  if (state.phase === "working") return;
  if (!canTalk()) {
    setPhase(restingPhase(), state.link.ready ? "Ouvre Vox sur ton ordinateur" : "Connexion…");
    vibrate(30);
    return;
  }

  const capture = {
    pointerId: event.pointerId,
    startY: event.clientY,
    startedAt: performance.now(),
    latched: false,
    released: false,
    swiped: false,
    live: false,
  };
  state.capture = capture;
  trace("press", { codec: state.codecs.join("+") || "aucun" });
  ui.talk.setPointerCapture?.(event.pointerId);
  setMode(state.baseMode);
  body.dataset.holding = "true";

  const wasAllowed = state.micAllowed;
  const preparing = state.mic.prepare();
  if (state.mic.ready) {
    begin(capture);
    return;
  }
  setHint("Activation du micro…");
  preparing.then(
    () => {
      allowMic();
      if (state.capture !== capture) return;
      if (!wasAllowed) {
        // Ce geste a servi à autoriser le micro : la prochaine prise sera la bonne.
        endCapture();
        setPhase("idle", "Micro prêt. Maintiens pour parler");
        return;
      }
      begin(capture);
    },
    (error) => {
      endCapture();
      const denied = error?.kind === "denied";
      setPhase(
        "error",
        denied ? "Micro refusé : autorise-le dans les réglages du navigateur" : "Micro indisponible",
        { quietAfter: 6000 },
      );
      vibrate([30, 60, 30]);
    },
  );
}

function allowMic() {
  state.micAllowed = true;
  localStorage.setItem(MIC_KEY, "1");
}

function begin(capture) {
  capture.live = true;
  state.codec = pickCodec();
  state.take = {
    codec: state.codec,
    mode: state.mode,
    chunks: [],
    bytes: 0,
    acked: 0,
    ackAt: performance.now(),
    broken: false,
    delivered: false,
    attempts: 0,
  };
  const start = { t: "start", mode: state.mode, rate: 16000 };
  if (state.codec !== "pcm16") start.codec = state.codec;
  state.link.send(start, { queue: true });
  trace("begin", { codec: state.codec });
  try {
    state.mic.start(COMPRESSED.has(state.codec) ? state.codec : "");
  } catch {
    // Enregistreur compressé refusé par le navigateur : µ-law à la place.
    state.codec = state.codecs.includes("mulaw") ? "mulaw" : "pcm16";
    state.take.codec = state.codec;
    state.link.send({ t: "cancel" }, { queue: true });
    const retry = { t: "start", mode: state.mode, rate: 16000 };
    if (state.codec !== "pcm16") retry.codec = state.codec;
    state.link.send(retry, { queue: true });
    trace("begin", { codec: state.codec });
    state.mic.start();
  }
  vibrate(12);
  holdScreen(true);
  setPhase("listening", capture.latched ? "Touche pour envoyer" : "J’écoute…");
  startClock(capture);
}

function onPointerMove(event) {
  const capture = state.capture;
  if (!capture || capture.latched || capture.released || event.pointerId !== capture.pointerId) return;
  const rise = capture.startY - event.clientY;
  if (!capture.swiped && rise > SWIPE_PX) {
    capture.swiped = true;
    switchMode(state.mode === "dictation" ? "instruction" : "dictation");
  } else if (capture.swiped && rise < SWIPE_PX / 2) {
    capture.swiped = false;
    switchMode(state.baseMode);
  }
}

function onPointerUp(event) {
  const capture = state.capture;
  if (!capture || event.pointerId !== capture.pointerId || capture.released) return;
  capture.released = true;
  body.dataset.holding = "false";
  trace("release", { held: Math.round(performance.now() - capture.startedAt) });
  if (performance.now() - capture.startedAt < TAP_MS) {
    capture.latched = true;
    ui.cancel.hidden = false;
    if (capture.live) setHint("Touche pour envoyer");
    return;
  }
  finish();
}

function onPointerCancel(event) {
  const capture = state.capture;
  if (capture && event.pointerId === capture.pointerId && !capture.latched) cancel();
}

function switchMode(mode) {
  setMode(mode);
  vibrate(8);
  if (state.capture?.live) {
    if (state.take) state.take.mode = mode;
    state.link.send({ t: "mode", mode }, { queue: true });
  }
}

function endCapture() {
  state.capture = null;
  body.dataset.holding = "false";
  ui.cancel.hidden = true;
  clearInterval(state.timers.clock);
  renderLevel(0);
  holdScreen(false);
}

async function finish() {
  const capture = state.capture;
  if (!capture) return;
  endCapture();
  if (!capture.live) {
    setPhase(restingPhase());
    return;
  }
  setPhase("working", "Envoi…");
  state.sending = true;
  vibrate(10);
  const stopping = performance.now();
  try {
    await state.mic.stop();
  } catch {
    // Le micro a lâché : on envoie quand même ce qui est déjà parti.
  }
  if (!state.sending) return; // Connexion perdue entre-temps (voir onLost).
  if (state.take?.broken) {
    resend("coupée pendant la prise");
    return;
  }
  state.link.send({ t: "stop" }, { queue: true });
  trace("stop", { waited: Math.round(performance.now() - stopping), backlog: state.link.backlog });
  watchSending();
}

// Ce qui n'est pas encore arrivé au relais : d'après ses accusés de
// réception, sinon d'après le navigateur (ancien relais).
function backlogBytes() {
  const take = state.take;
  if (acknowledged()) return Math.max(0, take.bytes - take.acked);
  return state.link.backlog;
}

function acknowledged() {
  return Boolean((state.acks || state.link?.acks) && state.take);
}

// Pendant la prise : une connexion figée est abandonnée tout de suite. La
// prise continue sur le téléphone et partira en entier au lâcher.
function watchCapture() {
  const take = state.take;
  if (!acknowledged() || take.broken) return;
  const behind = backlogBytes() > 3 * BYTES_PER_SECOND[take.codec];
  if (behind && performance.now() - take.ackAt > ACK_STALL_MS) {
    take.broken = true;
    trace("broken", { backlog: backlogBytes() });
    state.link.restart();
  }
}

// Suit l'envoi de ce qui reste (réseau lent) : le délai d'attente de
// l'ordinateur ne commence qu'une fois tout arrivé au relais.
function watchSending() {
  clearInterval(state.timers.send);
  const take = state.take;
  const total = acknowledged() ? take.bytes : state.link.backlog;
  const showPercent = backlogBytes() > BYTES_PER_SECOND[state.codec];
  let last = backlogBytes();
  let progressAt = performance.now();
  const began = progressAt;
  const tick = () => {
    if (!state.sending) return stopSending();
    const left = backlogBytes();
    const done = acknowledged() ? take.delivered : left === 0;
    if (done) {
      stopSending();
      trace("sent", { waited: Math.round(performance.now() - began), backlog: total });
      armWorkTimeout();
      return;
    }
    if (left < last) {
      last = left;
      progressAt = performance.now();
    } else if (acknowledged() && performance.now() - take.ackAt > ACK_STALL_MS) {
      stopSending();
      resend("envoi figé");
      return;
    } else if (!acknowledged() && performance.now() - progressAt > SEND_STALL_MS) {
      stopSending();
      trace("stall", { backlog: left });
      fail("L’envoi ne passe plus : vérifie le réseau");
      return;
    }
    if (showPercent && state.phase === "working" && total > 0) {
      setHint(`Envoi… ${Math.min(99, Math.round((1 - left / total) * 100))} %`);
    }
  };
  state.timers.send = setInterval(tick, 250);
  tick();
}

// Renvoie la prise entière sur une connexion neuve : rien n'est perdu tant
// que le réseau finit par passer.
function resend(reason) {
  const take = state.take;
  if (!take) return;
  take.attempts += 1;
  trace("resend", { state: reason, backlog: take.bytes });
  if (take.attempts > MAX_ATTEMPTS) {
    fail("Réseau trop faible : dictée non envoyée");
    return;
  }
  take.acked = 0;
  take.delivered = false;
  take.broken = false;
  take.ackAt = performance.now();
  state.sending = true;
  state.link.restart();
  const start = { t: "start", mode: take.mode, rate: 16000, retry: take.attempts };
  if (take.codec !== "pcm16") start.codec = take.codec;
  state.link.send(start, { queue: true });
  for (const chunk of take.chunks) state.link.send(chunk, { queue: true });
  state.link.send({ t: "stop" }, { queue: true });
  setPhase("working", "Réseau lent : nouvel envoi…");
  watchSending();
}

function fail(message) {
  stopSending();
  clearTimeout(state.timers.work);
  setMode(state.baseMode);
  setPhase("error", message, { quietAfter: 6000 });
  vibrate([30, 60, 30]);
}

function stopSending() {
  state.sending = false;
  clearInterval(state.timers.send);
}

// La connexion est tombée avec une prise en route : le relais l'a annulée sur
// l'ordinateur. On le dit, plutôt que de laisser tourner « Envoi… ».
function onLost() {
  const take = state.take;
  if (state.capture?.live && acknowledged()) {
    // La prise continue sur le téléphone : elle partira en entier au lâcher.
    take.broken = true;
    trace("broken", { backlog: backlogBytes() });
    return;
  }
  if (state.sending && acknowledged()) {
    stopSending();
    setTimeout(() => resend("connexion perdue"), 0);
    return;
  }
  if (state.capture?.live) {
    state.mic.cancel();
    endCapture();
  } else if (!state.sending) {
    return;
  }
  stopSending();
  clearTimeout(state.timers.work);
  trace("lost");
  setMode(state.baseMode);
  setPhase("error", "Connexion coupée : dictée perdue, recommence", { quietAfter: 6000 });
  vibrate([30, 60, 30]);
}

// µ-law (G.711) : un octet par échantillon au lieu de deux, qualité téléphone,
// largement suffisante pour la transcription. Décodé par Vox sur l'ordinateur.
function encodeMulaw(buffer) {
  const samples = new Int16Array(buffer);
  const out = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let sample = samples[i];
    const sign = sample < 0 ? 0x80 : 0;
    if (sign) sample = -sample;
    if (sample > 32635) sample = 32635;
    sample += 0x84;
    let exponent = 7;
    for (let mask = 0x4000; exponent > 0 && (sample & mask) === 0; mask >>= 1) exponent--;
    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    out[i] = ~(sign | (exponent << 4) | mantissa) & 0xff;
  }
  return out.buffer;
}

// Le format le plus léger que l'ordinateur sait lire et le navigateur produire.
function pickCodec() {
  for (const codec of ["webm", "mp4"]) {
    if (state.codecs.includes(codec) && encodedSupported(codec)) return codec;
  }
  return state.codecs.includes("mulaw") ? "mulaw" : "pcm16";
}

function sendAudio(pcm) {
  if (COMPRESSED.has(state.take?.codec)) return; // Le PCM ne sert qu'au niveau sonore.
  keepAudio(state.codec === "mulaw" ? encodeMulaw(pcm) : pcm);
}

// Niveau sonore : affiché ici, et transmis à l'ordinateur quand il ne reçoit
// pas de PCM (format compressé) pour que sa pilule bouge aussi.
function onLevel(level) {
  renderLevel(level);
  const take = state.take;
  if (!state.capture?.live || !take || take.broken || !COMPRESSED.has(take.codec)) return;
  const now = performance.now();
  if (now - (state.levelAt || 0) < LEVEL_EVERY_MS) return;
  state.levelAt = now;
  state.link.send({ t: "level", v: Math.round(level * 100) / 100 });
}

function keepAudio(data) {
  const take = state.take;
  if (take) {
    take.chunks.push(data);
    take.bytes += data.byteLength;
    if (take.broken) return; // Partira en entier au lâcher.
  }
  state.link.send(data, { queue: true });
}

function cancel() {
  const capture = state.capture;
  if (!capture) return;
  endCapture();
  if (capture.live) {
    state.mic.cancel();
    state.link.send({ t: "cancel" }, { queue: true });
  }
  setMode(state.baseMode);
  setPhase(restingPhase(), "Annulé", { quietAfter: 1800 });
}

function armWorkTimeout() {
  clearTimeout(state.timers.work);
  state.timers.work = setTimeout(() => {
    if (state.phase === "working") {
      trace("timeout");
      setPhase("error", "Pas de réponse de l’ordinateur", { quietAfter: 5000 });
    }
  }, WORK_TIMEOUT_MS);
}

// ---------------------------------------------------------------------
// Messages de l'ordinateur
// ---------------------------------------------------------------------
function onMessage({ detail: message }) {
  if (message.t === "ack") {
    state.acks = true;
    const take = state.take;
    if (take && typeof message.bytes === "number" && message.bytes >= take.acked) {
      take.acked = message.bytes;
      take.ackAt = performance.now();
      if (message.stop) take.delivered = true;
    }
    return;
  }
  if (message.t === "caps") {
    state.codecs = Array.isArray(message.codecs) ? message.codecs : [];
    return;
  }
  if (message.t === "state") onComputerState(message);
  else if (message.t === "notice" && !state.capture && state.phase !== "working") {
    setPhase(restingPhase(), message.message, { quietAfter: 3000 });
  }
}

function onComputerState({ state: status, text, message }) {
  trace("state", { state: status });
  // L'ordinateur a pu conclure seul (durée maximale atteinte) : on suit.
  if (status in WORKING || status === "busy") {
    if (state.capture?.live) {
      state.mic.cancel();
      endCapture();
    }
  }
  clearTimeout(state.timers.work);
  // L'ordinateur a conclu la prise : la fin lui est parvenue.
  if (status !== "listening") stopSending();

  if (status in WORKING) {
    if (text) showTranscript(text, { pending: true });
    setPhase("working", WORKING[status]);
    armWorkTimeout();
  } else if (status === "done") {
    showTranscript(text);
    setMode(state.baseMode);
    setPhase("done", "Inséré sur l’ordinateur", { quietAfter: 3500 });
    vibrate(14);
  } else if (status === "review") {
    showTranscript(text);
    setMode(state.baseMode);
    setPhase("review", "Pas inséré : la fenêtre a changé");
    vibrate([20, 50, 20]);
  } else if (status === "busy") {
    setMode(state.baseMode);
    setPhase("error", message || "Vox est occupé sur l’ordinateur", { quietAfter: 4000 });
    vibrate([30, 60, 30]);
  } else if (status === "error") {
    setMode(state.baseMode);
    setPhase("error", message || "Problème sur l’ordinateur", { quietAfter: 5000 });
    vibrate([30, 60, 30]);
  } else if (status === "idle") {
    if (state.capture) return;
    setMode(state.baseMode);
    setPhase(restingPhase(), message || idleHint(), { quietAfter: message ? 3000 : 0 });
  }
}

function onAction(event) {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const name = button.dataset.action;
  if (!state.link.send({ t: "action", name })) {
    setHint("Ordinateur hors ligne");
    return;
  }
  vibrate(10);
  button.classList.add("is-sent");
  setTimeout(() => button.classList.remove("is-sent"), 900);
  if (name === "enter") setHint("Entrée envoyée", true);
  if (name === "undo") setHint("Annulé sur l’ordinateur", true);
}

// ---------------------------------------------------------------------
// Options, installation, appairage
// ---------------------------------------------------------------------
function openSheet() {
  resetUnpair();
  ui.sheetInstall.hidden = isStandalone();
  ui.sheetInstallNote.hidden = true;
  ui.sheet.hidden = false;
  ui.sheet.classList.remove("is-closing");
}

function closeSheet() {
  ui.sheet.classList.add("is-closing");
  setTimeout(() => {
    ui.sheet.hidden = true;
    ui.sheet.classList.remove("is-closing");
  }, 200);
}

function resetUnpair() {
  clearTimeout(state.timers.unpair);
  ui.sheetUnpair.dataset.armed = "false";
  ui.sheetUnpairLabel.textContent = "Délier ce téléphone";
}

function onUnpair() {
  if (ui.sheetUnpair.dataset.armed !== "true") {
    ui.sheetUnpair.dataset.armed = "true";
    ui.sheetUnpairLabel.textContent = "Toucher encore pour confirmer";
    state.timers.unpair = setTimeout(resetUnpair, 3500);
    return;
  }
  state.link.send({ t: "unpair" });
  setTimeout(() => {
    state.link.close();
    forgetPairing();
    closeSheet();
    showWelcome("Ce téléphone n’est plus relié.");
  }, 150);
}

function isStandalone() {
  return matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
}

function isIOS() {
  return /iPhone|iPad/.test(navigator.userAgent) || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));
}

const IOS_INSTALL = "Dans Safari : <b>Partager</b>, puis <b>Sur l’écran d’accueil</b>.";

function setupInstall() {
  if (isStandalone()) return;
  const dismissed = localStorage.getItem("vox.installDismissed") === "1";
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    state.installPrompt = event;
    if (!dismissed) {
      ui.bannerText.textContent = "Installe Vox pour l’ouvrir d’un geste.";
      ui.bannerAction.hidden = false;
      ui.banner.hidden = false;
    }
  });
  if (isIOS() && !dismissed) {
    ui.bannerText.innerHTML = `Pour l’ouvrir d’un geste : ${IOS_INSTALL.replace("Dans Safari : ", "")}`;
    ui.banner.hidden = false;
  }
  ui.bannerClose.addEventListener("click", () => {
    ui.banner.hidden = true;
    localStorage.setItem("vox.installDismissed", "1");
  });
  ui.bannerAction.addEventListener("click", promptInstall);
}

async function promptInstall() {
  const prompt = state.installPrompt;
  if (!prompt) return false;
  state.installPrompt = null;
  ui.banner.hidden = true;
  await prompt.prompt();
  return true;
}

async function onSheetInstall() {
  if (await promptInstall()) {
    closeSheet();
    return;
  }
  ui.sheetInstallNote.innerHTML = isIOS()
    ? IOS_INSTALL
    : "Dans le menu du navigateur : <b>Ajouter à l’écran d’accueil</b>.";
  ui.sheetInstallNote.hidden = false;
}

// ---------------------------------------------------------------------
// Scanner intégré
// ---------------------------------------------------------------------
async function openScanner() {
  if (state.scanner) return;
  if (state.capture) cancel();
  if (state.phase !== "working") state.mic?.release();
  if (!ui.sheet.hidden) closeSheet();
  ui.scan.hidden = false;
  ui.scan.classList.remove("is-found", "is-blind");
  ui.scanPaste.hidden = true;
  ui.scanPasteToggle.hidden = false;
  scanHint("Ouverture de la caméra… Autorise l’accès si ton téléphone te le demande.");
  const scanner = new Scanner(ui.scanVideo, onScanned);
  state.scanner = scanner;
  const timeout = setTimeout(() => {
    if (state.scanner === scanner) scanHint("Caméra en attente. Tu peux aussi coller le lien d’appairage.");
  }, 3500);
  try {
    await scanner.start();
    if (state.scanner === scanner) scanHint("Vise le code affiché par Vox sur l’ordinateur");
  } catch (error) {
    if (state.scanner !== scanner) return;
    scanner.stop();
    ui.scan.classList.add("is-blind");
    scanHint(
      error.kind === "denied"
        ? "Caméra refusée. Colle le lien copié dans Vox (« Copier le lien »)."
        : "Caméra indisponible. Colle le lien copié dans Vox (« Copier le lien »).",
      true,
    );
    showPaste();
  } finally {
    clearTimeout(timeout);
  }
}

function closeScanner() {
  state.scanner?.stop();
  state.scanner = null;
  clearTimeout(state.timers.scan);
  ui.scan.hidden = true;
}

function scanHint(text, alert = false) {
  ui.scanHint.textContent = text;
  ui.scanHint.classList.toggle("is-alert", alert);
}

function showPaste() {
  ui.scanPaste.hidden = false;
  ui.scanPasteToggle.hidden = true;
  ui.scanInput.focus();
}

function onScanned(text) {
  const pairing = pairingFromText(text);
  if (!pairing) {
    scanHint("Ce code n’est pas un code Vox", true);
    clearTimeout(state.timers.scan);
    state.timers.scan = setTimeout(() => scanHint("Vise le code affiché par Vox sur l’ordinateur"), 1800);
    return false;
  }
  state.scanner?.stop();
  ui.scan.classList.add("is-found");
  scanHint("Code reconnu");
  vibrate(20);
  // L'ancien appairage est rendu à l'ordinateur précédent avant de partir.
  if (state.link?.online && (state.link.room !== pairing.room || state.link.token !== pairing.token)) {
    state.link.send({ t: "unpair" });
  }
  setTimeout(() => usePairing(pairing), 380);
  return true;
}

function wireScanner() {
  for (const button of document.querySelectorAll("[data-scan]")) {
    button.addEventListener("click", openScanner);
  }
  ui.scanClose.addEventListener("click", closeScanner);
  ui.scanPasteToggle.addEventListener("click", showPaste);
  ui.scanPaste.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!onScanned(ui.scanInput.value)) ui.scanInput.select();
  });
  window.addEventListener("pagehide", closeScanner);
}

function showWelcome(alert) {
  body.dataset.screen = "welcome";
  if (alert) {
    ui.welcomeLead.textContent = alert + " Relie-le de nouveau depuis l’ordinateur.";
    ui.welcomeLead.classList.add("is-alert");
  }
}

// ---------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------
function wire() {
  ui.connectionRetry.addEventListener("click", retryConnection);
  ui.sheetRetry.addEventListener("click", retryConnection);
  ui.talk.addEventListener("pointerdown", onPointerDown);
  ui.talk.addEventListener("pointermove", onPointerMove);
  ui.talk.addEventListener("pointerup", onPointerUp);
  ui.talk.addEventListener("pointercancel", onPointerCancel);
  ui.talk.addEventListener("contextmenu", (event) => event.preventDefault());
  ui.talk.addEventListener("keydown", (event) => {
    if ((event.key === " " || event.key === "Enter") && !event.repeat) {
      event.preventDefault();
      if (state.capture) finish();
      else onPointerDown({ preventDefault() {}, pointerId: -1, clientY: 0 });
    }
  });
  ui.cancel.addEventListener("click", cancel);
  ui.actions.addEventListener("click", onAction);
  for (const button of ui.modes) {
    button.addEventListener("click", () => {
      state.baseMode = button.dataset.mode;
      switchMode(button.dataset.mode);
    });
  }
  ui.menu.addEventListener("click", openSheet);
  ui.sheet.addEventListener("click", (event) => {
    if (event.target.closest("[data-close]")) closeSheet();
  });
  ui.sheetUnpair.addEventListener("click", onUnpair);
  ui.sheetInstall.addEventListener("click", onSheetInstall);

  document.addEventListener("visibilitychange", () => {
    trace(document.hidden ? "hidden" : "visible", { backlog: state.link?.backlog ?? 0 });
    if (document.hidden) {
      if (state.capture) cancel();
      state.mic.release();
      return;
    }
    // Retour au premier plan : prêt tout de suite, vérification en fond. Une
    // page restée ouverte en arrière-plan cherche aussi une nouvelle version.
    navigator.serviceWorker?.getRegistration().then((registration) => registration?.update()).catch(() => {});
    if (state.link && !state.link.ready) beginOptimism();
    state.link?.wake();
    if (state.micAllowed && !state.scanner) state.mic.warm();
  });
  window.addEventListener("online", () => state.link?.wake());
  window.addEventListener("offline", () => renderLink({ link: "offline", computer: state.link.computer }));
  // Un réseau peut se couper sans événement du navigateur (veille, Wi-Fi).
  setInterval(() => {
    if (!document.hidden && !state.capture && state.phase !== "working") state.link?.wake();
  }, 15000);
}

async function start() {
  ui.sheetMeta.textContent = `Vox · version ${VERSION}`;
  setMode("dictation");
  if ("serviceWorker" in navigator) {
    // Une nouvelle version vient de prendre la main : on recharge pour ne
    // garder qu'une seule version en mémoire (sauf en pleine prise de parole).
    const updating = Boolean(navigator.serviceWorker.controller);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (updating && !state.capture && state.phase !== "working") location.reload();
    });
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(() => {});
  }

  // Un nouveau code scanné alors que la page est déjà ouverte.
  window.addEventListener("hashchange", () => location.reload());
  wireScanner();

  const pairing = loadPairing();
  if (!pairing) {
    showWelcome();
    return;
  }

  // Rien n'est attendu avant de se connecter : nom et micro se précisent en fond.
  state.mic = new Mic({
    onChunk: sendAudio,
    onEncoded: keepAudio,
    onLevel,
  });
  state.link = new Link({ ...pairing, name: quickDeviceName() });
  state.link.addEventListener("status", ({ detail }) => {
    renderLink(detail);
    if (detail.link === "open") flushTraces();
  });
  state.link.addEventListener("message", onMessage);
  state.link.addEventListener("lost", onLost);
  state.link.addEventListener("revoked", () => {
    state.mic.release();
    forgetPairing();
    showWelcome("Ce téléphone n’est plus relié.");
  });
  state.link.connect();
  trace("boot", { version: VERSION });

  wire();
  setupInstall();
  body.dataset.screen = "app";
  beginOptimism();
  renderLink({ link: "connecting", computer: state.link.computer });

  refreshDeviceName();
  micPermission().then((permission) => {
    if (permission === "granted") {
      allowMic();
      if (!state.scanner && !document.hidden) state.mic.warm();
    } else if (permission === "prompt" || permission === "denied") {
      state.micAllowed = false;
      localStorage.removeItem(MIC_KEY);
    }
    settle();
  });
}

start();
