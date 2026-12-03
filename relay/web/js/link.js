// Liaison avec l'ordinateur à travers le relais (WebSocket).
//
// Événements émis (CustomEvent, détail entre parenthèses) :
//   status   ({ link, computer })  link : "connecting" | "open" | "offline" | "unreachable"
//   message  (objet JSON reçu de l'ordinateur)
//   revoked  ()                    le relais refuse ce téléphone
//   lost     ()                    une connexion s'est perdue avec des envois
//                                  en route : la prise en cours est perdue

const CLOSE_NOT_ALLOWED = 4003;
const MAX_QUEUE_BYTES = 8 * 1024 * 1024;
// Sur un réseau mobile faible, une réponse peut mettre 2 s à revenir.
const PROBE_MS = 4000;
const PROBE_MAX_MS = 30000;
const CONNECT_MS = 8000;

export class Link extends EventTarget {
  constructor({ room, token, name }) {
    super();
    this.room = room;
    this.token = token;
    this.name = name;
    this.socket = null;
    this.ready = false;
    this.computer = { online: false, name: "" };
    this.retry = 0;
    this.retryTimer = 0;
    this.queue = [];
    this.queued = 0;
    this.stopped = false;
    this.probeTimer = 0;
    this.connectTimer = 0;
    this.acks = false;
  }

  get online() {
    return this.ready && this.computer.online;
  }

  // Résumé pour le journal de diagnostic : r = authentifié, o = ordinateur
  // en ligne, puis l'état du canal (0 ouverture, 1 ouvert, 2-3 fermeture).
  get debugState() {
    const socket = this.socket;
    return `${this.ready ? "r" : "-"}${this.online ? "o" : "-"}${socket ? socket.readyState : "x"}`;
  }

  // Trace de diagnostic : directe, hors file d'attente (le relais la journalise).
  sendTrace(payload) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }

  // Octets pas encore partis : file d'attente, plus ce que le navigateur n'a
  // pas encore envoyé sur le réseau (connexion lente).
  get backlog() {
    const socket = this.socket;
    const buffered = socket && socket.readyState === WebSocket.OPEN ? socket.bufferedAmount : 0;
    return this.queued + buffered;
  }

  // Connexion pas encore établie (ouverture de l'app, reprise) : on peut déjà
  // préparer des messages, ils partiront dès qu'elle sera prête.
  get pending() {
    return !this.stopped && !this.ready;
  }

  connect() {
    this.stopped = false;
    if (this.socket && this.socket.readyState <= WebSocket.OPEN) return;
    clearTimeout(this.retryTimer);
    const scheme = location.protocol === "https:" ? "wss" : "ws";
    const socket = new WebSocket(`${scheme}://${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.ready = false;
    this.emitStatus("connecting");
    this.connectTimer = setTimeout(() => {
      if (this.socket !== socket || this.ready) return;
      this.detach();
      this.emitStatus(navigator.onLine === false ? "offline" : "unreachable");
      this.scheduleRetry();
    }, CONNECT_MS);

    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      socket.send(
        JSON.stringify({ t: "auth", role: "phone", room: this.room, token: this.token, name: this.name }),
      );
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || typeof event.data !== "string") return;
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      clearTimeout(this.probeTimer);
      this.receive(message);
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      clearTimeout(this.connectTimer);
      clearTimeout(this.probeTimer);
      const wasReady = this.ready;
      this.socket = null;
      this.ready = false;
      // Ce qui était parti sur cette connexion est perdu (le relais annule la
      // prise) : le reste de la file n'a plus de sens.
      if (wasReady) {
        this.dropQueue();
        this.dispatchEvent(new CustomEvent("lost"));
      }
      if (event.code === CLOSE_NOT_ALLOWED) {
        this.stopped = true;
        this.dispatchEvent(new CustomEvent("revoked"));
        return;
      }
      this.emitStatus(navigator.onLine === false ? "offline" : "unreachable");
      this.scheduleRetry();
    });
  }

  receive(message) {
    if (message.t === "pong") return;
    if (message.t === "ready") {
      clearTimeout(this.connectTimer);
      this.ready = true;
      this.retry = 0;
      this.computer = message.computer;
      // Le relais accuse réception de l'audio (versions récentes).
      this.acks = Boolean(message.acks);
      if (!this.computer.online) this.dropQueue();
      this.emitStatus("open");
      this.flush();
    } else if (message.t === "computer") {
      this.computer = { online: message.online, name: message.name };
      this.emitStatus("open");
      if (!message.online) this.dropQueue();
      else this.flush();
    } else {
      this.dispatchEvent(new CustomEvent("message", { detail: message }));
    }
  }

  emitStatus(link) {
    this.dispatchEvent(new CustomEvent("status", { detail: { link, computer: this.computer } }));
  }

  scheduleRetry() {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    const delay = Math.min(10000, 400 * 2 ** this.retry) * (0.8 + Math.random() * 0.4);
    this.retry = Math.min(this.retry + 1, 6);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  // Retour au premier plan, réseau retrouvé : on n'attend pas le prochain essai.
  // Une connexion qui semble ouverte peut être morte (téléphone en veille) :
  // une sonde la vérifie et la remplace aussitôt si elle ne répond pas.
  wake() {
    if (this.stopped) return;
    this.retry = 0;
    const socket = this.socket;
    if (!socket || socket.readyState > WebSocket.OPEN) {
      this.connect();
      return;
    }
    if (socket.readyState !== WebSocket.OPEN || !this.ready) return;
    clearTimeout(this.probeTimer);
    socket.send(JSON.stringify({ t: "ping" }));
    // La réponse arrive après tout ce qui attendait avant la sonde : tant que
    // l'envoi avance, la connexion est lente, pas morte.
    const started = performance.now();
    let buffered = socket.bufferedAmount;
    const check = () => {
      if (this.socket !== socket) return;
      const now = socket.bufferedAmount;
      if (now < buffered && performance.now() - started < PROBE_MAX_MS) {
        buffered = now;
        this.probeTimer = setTimeout(check, PROBE_MS);
        return;
      }
      this.reconnect();
    };
    this.probeTimer = setTimeout(check, PROBE_MS);
  }

  close() {
    this.stopped = true;
    this.detach();
  }

  reconnect() {
    if (this.stopped) return;
    this.retry = 0;
    this.detach();
    this.connect();
  }

  // Connexion neuve sans signaler de perte : l'appelant renvoie lui-même ce
  // qui était en route (connexion figée).
  restart() {
    if (this.stopped) return;
    this.retry = 0;
    this.detach({ silent: true });
    this.connect();
  }

  detach({ silent = false } = {}) {
    clearTimeout(this.retryTimer);
    clearTimeout(this.probeTimer);
    clearTimeout(this.connectTimer);
    const lost = this.ready || this.queue.length > 0;
    this.dropQueue();
    const socket = this.socket;
    this.socket = null;
    this.ready = false;
    socket?.close(1000);
    if (lost && !silent && !this.stopped) this.dispatchEvent(new CustomEvent("lost"));
  }

  // JSON ou ArrayBuffer. Pendant une prise, ce qui ne peut pas partir tout de
  // suite (reconnexion en cours) attend, dans une limite raisonnable.
  send(payload, { queue = false } = {}) {
    const data = payload instanceof ArrayBuffer ? payload : JSON.stringify(payload);
    if (this.online && this.socket?.readyState === WebSocket.OPEN && this.queue.length === 0) {
      this.socket.send(data);
      return true;
    }
    if (!queue) return false;
    const size = typeof data === "string" ? data.length : data.byteLength;
    if (this.queued + size > MAX_QUEUE_BYTES) return false;
    this.queue.push(data);
    this.queued += size;
    return true;
  }

  flush() {
    if (!this.online || this.socket?.readyState !== WebSocket.OPEN) return;
    for (const data of this.queue) this.socket.send(data);
    this.dropQueue();
  }

  dropQueue() {
    this.queue = [];
    this.queued = 0;
  }
}
