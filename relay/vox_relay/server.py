"""Serveur du relais : page du téléphone et canal WebSocket `/ws`.

Le relais ne comprend pas l'audio ni les consignes : il authentifie, puis
transmet. Les messages texte sont du JSON avec un champ `t` (type) ; l'audio
voyage en messages binaires (PCM 16 bits, 16 kHz, mono), uniquement du
téléphone qui parle vers l'ordinateur.

Protocole complet : relay/README.md.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import time
from pathlib import Path
from typing import Any

from aiohttp import WSCloseCode, WSMsgType, web

from . import __version__
from .rooms import (
    MAX_PHONES_PER_ROOM,
    Peer,
    Registry,
    Room,
    clean_allowlist,
    clean_name,
    fingerprint,
    room_for_secret,
    valid_room,
    valid_token,
)

log = logging.getLogger("vox_relay")

AUTH_TIMEOUT = 10.0
HEARTBEAT = 25.0  # Cloudflare coupe une connexion muette au bout de 100 s.
# Accusé de réception de l'audio (`ack`) : le téléphone ne peut pas savoir
# autrement ce qui est vraiment arrivé (Chrome annonce « parti » dès que les
# données quittent la page, même si le réseau les retient ensuite).
ACK_EVERY = 4000  # octets : 1,3 s d’Opus, un quart de seconde de µ-law
MAX_MESSAGE = 256 * 1024

# Codes de fermeture (plage 4000-4999 réservée aux applications).
CLOSE_BAD_AUTH = 4001
CLOSE_NOT_ALLOWED = 4003
CLOSE_ROOM_FULL = 4008
CLOSE_REPLACED = 4009
CLOSE_RELAY_FULL = 4013

# Types que le relais traite lui-même et ne transmet jamais.
_RESERVED = {"auth", "allow", "ready", "computer", "phone", "ping", "pong", "trace"}

# Journal de diagnostic d'une prise : heures, tailles et décisions du relais,
# jamais le son ni le texte. `trace` vient de la page du téléphone (étapes vues
# de son côté, avec son heure : l'écart révèle un envoi resté coincé).
TRACE_FIELDS = ("phase", "link", "backlog", "codec", "held", "waited", "state", "version")


def _now_ms() -> int:
    return int(time.time() * 1000)


class _Take:
    """Compteurs d'une connexion de téléphone, pour le journal."""

    def __init__(self) -> None:
        self.opened = time.monotonic()
        self.started = 0.0
        self.audio = 0
        self.dropped = 0
        self.last_audio = 0.0
        self.acked = 0

    def since(self, moment: float) -> str:
        return f"{time.monotonic() - moment:.1f}s" if moment else "-"

REGISTRY = web.AppKey("registry", Registry)
WEB_ROOT = web.AppKey("web_root", Path)


# ----------------------------------------------------------------------
# Envoi
# ----------------------------------------------------------------------
async def _send(peer: Peer | None, payload: dict[str, Any]) -> None:
    if peer is None or peer.socket.closed:
        return
    # Une erreur d'envoi signifie une connexion qui se ferme : sa propre boucle
    # s'en occupe.
    with contextlib.suppress(ConnectionError, RuntimeError):
        await peer.socket.send_str(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))


async def _send_bytes(peer: Peer | None, data: bytes) -> None:
    if peer is None or peer.socket.closed:
        return
    with contextlib.suppress(ConnectionError, RuntimeError):
        await peer.socket.send_bytes(data)


async def _close(peer: Peer, code: int, reason: str) -> None:
    if not peer.socket.closed:
        await peer.socket.close(code=code, message=reason.encode())


def _phone_info(phone: Peer) -> dict[str, str]:
    return {"id": phone.fingerprint, "name": phone.name}


def _computer_state(room: Room) -> dict[str, Any]:
    computer = room.computer
    return {"online": computer is not None, "name": computer.name if computer else ""}


# ----------------------------------------------------------------------
# Ordinateur
# ----------------------------------------------------------------------
async def _apply_allowlist(room: Room) -> None:
    accepted, refused = room.review()
    for phone in refused:
        await _close(phone, CLOSE_NOT_ALLOWED, "phone not allowed")
    for phone in accepted:
        await _send(phone, {"t": "computer", **_computer_state(room)})
        await _send(room.computer, {"t": "phone", "online": True, **_phone_info(phone)})


async def _serve_computer(ws: web.WebSocketResponse, registry: Registry, hello: dict) -> None:
    secret = hello.get("secret")
    if not valid_token(secret):
        await ws.close(code=CLOSE_BAD_AUTH, message=b"bad secret")
        return
    room = registry.open(room_for_secret(secret))
    if room is None:
        await ws.close(code=CLOSE_RELAY_FULL, message=b"relay full")
        return

    previous = room.computer
    me = Peer(ws, clean_name(hello.get("name"), "Ordinateur"))
    room.computer = me
    room.allowed = clean_allowlist(hello.get("allowed"))
    if previous is not None:
        await _close(previous, CLOSE_REPLACED, "replaced")
    log.info("ordinateur connecté (salon %s…)", room.id[:6])

    await _send(me, {"t": "ready", "room": room.id})
    # Chaque téléphone présent est rejugé face à ce nouvel ordinateur : les
    # autorisés le voient arriver, l'ordinateur les voit en ligne.
    for phone in room.phones:
        phone.authorized = False
    await _apply_allowlist(room)

    try:
        async for message in ws:
            if message.type != WSMsgType.TEXT:
                continue
            payload = _parse(message.data)
            if payload is None:
                continue
            kind = payload.get("t")
            if kind == "ping":
                await _send(me, {"t": "pong"})
            elif kind == "allow":
                room.allowed = clean_allowlist(payload.get("allowed"))
                await _apply_allowlist(room)
            elif kind not in _RESERVED:
                target = payload.pop("to", None)
                for phone in room.online_phones():
                    if target is None or phone.fingerprint == target:
                        await _send(phone, payload)
    finally:
        if room.computer is me:
            room.computer = None
            room.speaker = None
            for phone in room.online_phones():
                phone.authorized = False
                await _send(phone, {"t": "computer", "online": False, "name": me.name})
        registry.release(room)
        log.info("ordinateur déconnecté (salon %s…)", room.id[:6])


# ----------------------------------------------------------------------
# Téléphone
# ----------------------------------------------------------------------
async def _serve_phone(
    ws: web.WebSocketResponse, registry: Registry, hello: dict, agent: str = ""
) -> None:
    room_id, token = hello.get("room"), hello.get("token")
    if not valid_room(room_id) or not valid_token(token):
        await ws.close(code=CLOSE_BAD_AUTH, message=b"bad pairing")
        return
    room = registry.open(room_id)
    if room is None:
        await ws.close(code=CLOSE_RELAY_FULL, message=b"relay full")
        return
    if len(room.phones) >= MAX_PHONES_PER_ROOM:
        registry.release(room)
        await ws.close(code=CLOSE_ROOM_FULL, message=b"room full")
        return

    me = Peer(ws, clean_name(hello.get("name"), "Téléphone"), fingerprint(token))
    if room.computer is not None and me.fingerprint not in room.allowed:
        registry.release(room)
        await ws.close(code=CLOSE_NOT_ALLOWED, message=b"phone not allowed")
        return
    me.authorized = room.computer is not None
    room.phones.append(me)
    take = _Take()
    tag = f"tél {me.fingerprint[:6]} salon {room.id[:6]}…"
    log.info(
        "%s connecté (%s, %s, ordinateur %s)",
        tag,
        me.name,
        _browser(agent),
        "présent" if room.computer else "absent",
    )

    await _send(
        me, {"t": "ready", "id": me.fingerprint, "computer": _computer_state(room), "acks": True}
    )
    if me.authorized:
        await _send(room.computer, {"t": "phone", "online": True, **_phone_info(me)})

    try:
        async for message in ws:
            if message.type == WSMsgType.TEXT and _is_ping(message.data):
                # Sonde du téléphone au retour au premier plan : la connexion
                # est-elle encore vivante ? Répondue même en attente.
                await _send(me, {"t": "pong"})
                continue
            if message.type == WSMsgType.TEXT:
                trace = _parse(message.data)
                if trace is not None and trace.get("t") == "trace":
                    _log_trace(tag, trace)
                    continue
            if not me.authorized or room.computer is None:
                if message.type == WSMsgType.BINARY:
                    take.dropped += len(message.data)
                else:
                    log.info("%s message ignoré (ordinateur absent ou non autorisé)", tag)
                continue  # En attente de l'ordinateur : rien n'est relayé.
            if message.type == WSMsgType.BINARY:
                if room.speaker is me:
                    take.audio += len(message.data)
                    take.last_audio = time.monotonic()
                    await _send_bytes(room.computer, message.data)
                    if take.audio - take.acked >= ACK_EVERY:
                        take.acked = take.audio
                        await _send(me, {"t": "ack", "bytes": take.audio})
                else:
                    take.dropped += len(message.data)
                continue
            if message.type != WSMsgType.TEXT:
                continue
            payload = _parse(message.data)
            if payload is None or payload.get("t") in _RESERVED:
                continue
            kind = payload["t"]
            if kind == "start":
                previous = room.speaker
                if previous is not None and previous is not me and previous.fingerprint == me.fingerprint:
                    # Le même téléphone renvoie sa prise sur une connexion neuve
                    # (l'ancienne est figée) : l'ordinateur repart de zéro.
                    log.info("%s reprise sur une nouvelle connexion", tag)
                    await _send(room.computer, {"t": "cancel", "from": me.fingerprint})
                room.speaker = me
                take.started = time.monotonic()
                take.audio = take.dropped = take.acked = 0
                log.info(
                    "%s début de prise (%s%s)",
                    tag,
                    payload.get("codec", "pcm16"),
                    f", essai {payload['retry']}" if isinstance(payload.get("retry"), int) else "",
                )
            elif kind in {"stop", "cancel"} and room.speaker is not me:
                log.info(
                    "%s %s IGNORÉ : ce téléphone n'est pas celui qui parle (%s)",
                    tag,
                    kind,
                    "personne" if room.speaker is None else "autre connexion",
                )
                continue  # Seul le téléphone qui parle peut conclure.
            elif kind in {"stop", "cancel"}:
                log.info(
                    "%s %s reçu après %s, audio %d o (dernier paquet il y a %s), audio ignoré %d o",
                    tag,
                    kind,
                    take.since(take.started),
                    take.audio,
                    take.since(take.last_audio),
                    take.dropped,
                )
            payload["from"] = me.fingerprint
            await _send(room.computer, payload)
            if kind == "stop":
                await _send(me, {"t": "ack", "bytes": take.audio, "stop": True})
            if kind in {"stop", "cancel"}:
                room.speaker = None
    finally:
        log.info(
            "%s déconnecté après %s (code %s%s)",
            tag,
            take.since(take.opened),
            ws.close_code,
            ", prise en cours annulée" if room.speaker is me else "",
        )
        if me in room.phones:
            room.phones.remove(me)
        if room.speaker is me:
            room.speaker = None
            await _send(room.computer, {"t": "cancel", "from": me.fingerprint})
        # Le même téléphone peut avoir une autre connexion encore vivante (une
        # neuve, ouverte pendant que celle-ci était figée) : il reste en ligne.
        still_here = any(
            phone.authorized and phone.fingerprint == me.fingerprint for phone in room.phones
        )
        if me.authorized and not still_here:
            await _send(room.computer, {"t": "phone", "online": False, **_phone_info(me)})
        registry.release(room)


def _log_trace(tag: str, trace: dict) -> None:
    event = str(trace.get("e", "?"))[:24]
    at = trace.get("at")
    delay = f"{_now_ms() - at} ms" if isinstance(at, int) else "?"
    details = " ".join(
        f"{key}={str(trace[key])[:24]}" for key in TRACE_FIELDS if key in trace
    )
    log.info("%s page : %s (arrivé %s après) %s", tag, event, delay, details)


def _browser(agent: str) -> str:
    """Famille de navigateur seulement (pas l'en-tête complet)."""
    for needle, label in (
        ("CriOS", "Chrome iOS"),
        ("FxiOS", "Firefox iOS"),
        ("EdgiOS", "Edge iOS"),
        ("iPhone", "Safari iPhone"),
        ("iPad", "Safari iPad"),
        ("SamsungBrowser", "Samsung Internet"),
        ("Firefox", "Firefox"),
        ("EdgA", "Edge Android"),
        ("Android", "Chrome Android"),
    ):
        if needle in agent:
            return label
    return "navigateur inconnu"


# ----------------------------------------------------------------------
# Point d'entrée WebSocket
# ----------------------------------------------------------------------
def _is_ping(data: str) -> bool:
    payload = _parse(data)
    return payload is not None and payload.get("t") == "ping"


def _parse(data: str) -> dict | None:
    try:
        payload = json.loads(data)
    except ValueError:
        return None
    if not isinstance(payload, dict) or not isinstance(payload.get("t"), str):
        return None
    return payload


async def websocket(request: web.Request) -> web.WebSocketResponse:
    ws = web.WebSocketResponse(heartbeat=HEARTBEAT, max_msg_size=MAX_MESSAGE, compress=False)
    await ws.prepare(request)
    registry = request.app[REGISTRY]
    try:
        first = await asyncio.wait_for(ws.receive(), AUTH_TIMEOUT)
    except TimeoutError:
        await ws.close(code=CLOSE_BAD_AUTH, message=b"auth timeout")
        return ws
    hello = _parse(first.data) if first.type == WSMsgType.TEXT else None
    if hello is None or hello.get("t") != "auth":
        await ws.close(code=CLOSE_BAD_AUTH, message=b"auth expected")
        return ws

    role = hello.get("role")
    if role == "computer":
        await _serve_computer(ws, registry, hello)
    elif role == "phone":
        await _serve_phone(ws, registry, hello, request.headers.get("User-Agent", ""))
    else:
        await ws.close(code=CLOSE_BAD_AUTH, message=b"unknown role")
    if not ws.closed:
        await ws.close(code=WSCloseCode.GOING_AWAY)
    return ws


# ----------------------------------------------------------------------
# Page du téléphone
# ----------------------------------------------------------------------
async def health(request: web.Request) -> web.Response:
    return web.json_response({"ok": True, "version": __version__, **request.app[REGISTRY].stats()})


async def index(request: web.Request) -> web.FileResponse:
    return web.FileResponse(request.app[WEB_ROOT] / "index.html")


@web.middleware
async def headers(request: web.Request, handler):
    response = await handler(request)
    if isinstance(response, web.WebSocketResponse):
        return response
    host = request.host
    response.headers.setdefault("Cache-Control", "no-cache")
    if request.path == "/sw.js":
        # Le cache applicatif reste instantané, mais son programme de mise à
        # jour doit être revérifié même par les anciennes installations.
        response.headers["Cache-Control"] = "no-store"
        response.headers["Cloudflare-CDN-Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Permissions-Policy"] = "microphone=(self), camera=(self), geolocation=()"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; "
        f"connect-src 'self' wss://{host} ws://{host}; "
        "img-src 'self' data:; style-src 'self'; script-src 'self'; "
        "worker-src 'self'; manifest-src 'self'; base-uri 'none'; "
        "form-action 'none'; frame-ancestors 'none'"
    )
    return response


def create_app(web_root: Path | None = None) -> web.Application:
    default = Path(__file__).resolve().parent.parent / "web"
    root = web_root or Path(os.environ.get("VOX_RELAY_WEB", default))
    app = web.Application(middlewares=[headers])
    app[REGISTRY] = Registry()
    app[WEB_ROOT] = root
    app.router.add_get("/ws", websocket)
    app.router.add_get("/healthz", health)
    app.router.add_get("/", index)
    app.router.add_static("/", root, show_index=False, follow_symlinks=False)
    return app
