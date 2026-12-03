# Relais Vox (vox.vled.fr)

Dicter depuis le téléphone : on parle sur le téléphone, le texte s'écrit sur
l'ordinateur, dans la fenêtre active, avec le même traitement qu'une dictée au
clavier (transcription, nettoyage, mode consigne).

```
téléphone (page web)  ⇄  relais (ce dossier)  ⇄  Vox sur l'ordinateur
```

Le relais ne fait que transmettre. Il ne garde rien sur disque, ne transcrit
rien et ne voit aucune clé d'API : la transcription reste faite par Vox, sur
l'ordinateur, avec ses propres réglages.

## Contenu

| Chemin | Rôle |
|---|---|
| `vox_relay/server.py` | Serveur aiohttp : page du téléphone et canal WebSocket `/ws` |
| `vox_relay/rooms.py` | Salons (un ordinateur, ses téléphones), autorisations, limites |
| `web/` | Page du téléphone, sans dépendance ni étape de construction |
| `web/js/main.js` | Écran, gestes du bouton, états renvoyés par l'ordinateur |
| `web/js/link.js` | Connexion au relais, reconnexion automatique, file d'attente |
| `web/js/mic.js`, `capture-worklet.js` | Micro : Opus/AAC (MediaRecorder) ou 16 kHz mono par paquets de 80 ms ; niveau sonore |
| `web/js/scanner.js`, `scan-worker.js` | Scanner de code intégré (BarcodeDetector, sinon jsQR) |
| `web/vendor/` | jsQR 1.4.0 minifié (Apache-2.0), pour Safari qui ne lit pas les QR |
| `web/sw.js` | Ouverture instantanée depuis le cache, mise à jour en arrière-plan |
| `tests/` | Tests du relais (`uv run pytest`) |
| `tools/make_icons.py` | Régénère les PNG à partir de `web/icons/icon.svg` |

Côté ordinateur : `src/vox/phone.py` (liaison) et `src/vox/ui/phone_window.py`
(appairage), dans le dépôt Vox.

## Appairage et sécurité

1. Vox crée un **secret d'ordinateur** (`phone_secret` dans `settings.json`).
   L'identifiant public du salon en est dérivé :
   `base64url(sha256("vox-room:" + secret))[:22]`. Seul le détenteur du secret
   peut donc occuper la place de l'ordinateur.
2. « Relier un téléphone » crée un **jeton de téléphone** aléatoire et affiche
   `https://vox.vled.fr/#<salon>.<jeton>` en code QR. Le fragment `#…` n'est
   jamais envoyé au serveur par le navigateur. Le code se scanne depuis l'app
   (bouton « Scanner le code ») : sur iPhone, l'app de l'écran d'accueil ne
   partage pas sa mémoire avec Safari, où l'appareil photo ouvrirait le lien.
   Seuls les liens de ce même relais sont acceptés.
3. Vox ne garde que l'**empreinte** du jeton
   (`sha256("vox-phone:" + jeton)[:32]`) et l'annonce au relais. Un téléphone
   n'est relayé que si l'empreinte de son jeton est annoncée.
4. Retirer un téléphone dans Vox (ou « Délier » sur le téléphone) retire
   l'empreinte : le relais ferme aussitôt la connexion (code 4003) et le
   téléphone revient à l'écran d'accueil.

Le chiffrement est celui de HTTPS/WSS jusqu'au relais. L'audio transite par le
relais sans y être conservé.

## Protocole (`/ws`)

Messages texte : JSON avec un champ `t`. Audio : messages binaires, du
téléphone qui parle vers l'ordinateur, dans le format le plus léger que
l'ordinateur annonce (`caps`) et que le navigateur sait produire :

| Format (`codec`) | Contenu | Débit | Décodage |
|---|---|---|---|
| `webm` | Opus (MediaRecorder, morceaux de 250 ms) | ~3 Ko/s | ffmpeg, à l'arrêt |
| `mp4` | AAC (Safari sans Opus) | ~4 Ko/s | ffmpeg, à l'arrêt |
| `mulaw` | G.711, 16 kHz mono | 16 Ko/s | au fil de l'eau |
| absent | PCM 16 bits LE, 16 kHz mono | 32 Ko/s | au fil de l'eau |

Avec un format compressé, l'ordinateur ne reçoit pas de PCM : la page envoie
le niveau sonore (`level {v}`, 5 fois par seconde) pour animer sa pilule.
Constaté le 03/12/2026 : un téléphone Android n'envoyait que ~10 Ko/s
pendant la prise, moins que le µ-law ; l'Opus passe en temps réel.

Premier message de chaque connexion (10 s au plus) :

```json
{"t": "auth", "role": "computer", "secret": "…", "allowed": ["<empreinte>", …], "name": "PC de Quentin"}
{"t": "auth", "role": "phone", "room": "<salon>", "token": "…", "name": "iPhone"}
```

| Sens | Message | Effet |
|---|---|---|
| relais → ordinateur | `ready` | Authentifié |
| relais → ordinateur | `phone` `{id, name, online}` | Téléphone en ligne / parti |
| ordinateur → relais | `allow` `{allowed}` | Nouvelle liste autorisée |
| relais → téléphone | `ready` `{id, computer: {online, name}}` | Authentifié |
| relais → téléphone | `computer` `{online, name}` | Ordinateur arrivé / parti |
| ordinateur → téléphone | `caps` `{codecs}` | Formats audio lus par l'ordinateur (`webm`, `mp4`, `mulaw`, `pcm16`), envoyé à chaque arrivée du téléphone |
| téléphone → ordinateur | `start` `{mode, codec?, retry?}` | Début de prise (`dictation` ou `instruction`) ; `codec` choisi, absent = PCM ; `retry` = renvoi |
| téléphone → ordinateur | `level` `{v}` | Niveau sonore (formats compressés) |
| téléphone → ordinateur | binaire | Audio de la prise |
| téléphone → ordinateur | `mode` `{mode}` | Bascule pendant la prise |
| téléphone → ordinateur | `stop` / `cancel` | Fin de prise / abandon |
| téléphone → ordinateur | `action` `{name}` | `enter`, `undo` ou `reinsert` |
| téléphone → ordinateur | `unpair` | Le téléphone se délie |
| ordinateur → téléphones | `state` `{state, text?, message?}` | `listening`, `transcribing`, `rewording`, `instructing`, `done`, `review`, `idle`, `busy`, `error` |
| ordinateur → téléphones | `notice` `{message}` | Information courte (« Rien capté. ») |
| les deux → relais | `ping` | Le relais répond `pong` (connexion encore vivante ?) |
| relais → téléphone | `ack` `{bytes, stop?}` | Audio de la prise arrivé au relais |
| téléphone → relais | `trace` `{e, at, …}` | Étape de la page, pour le journal (jamais transmis) |

Le relais ajoute `from` (empreinte de l'expéditeur) à ce qu'il transmet à
l'ordinateur. Codes de fermeture : 4001 authentification refusée, 4003
téléphone non autorisé, 4008 salon plein, 4009 un autre ordinateur a pris la
place, 4013 relais plein.


## Ouverture instantanée

La page affiche d'emblée le dernier état connu de l'ordinateur (mémorisé sur le
téléphone) et le bouton répond avant que la connexion soit établie : le début
de prise et l'audio attendent dans une file, puis partent dans l'ordre. Si
l'ordinateur se révèle absent, la prise est abandonnée ; si la connexion
traîne plus de 3 s, l'écran affiche « Connexion… ». Au retour au premier plan,
un `ping` vérifie la connexion et la remplace aussitôt si elle ne répond plus
en 1,5 s. Le micro est ouvert dès l'ouverture quand il est déjà autorisé.

## Réseau lent ou connexion figée

L'audio part en direct pendant la prise. Sur un réseau mobile faible, il peut
s'accumuler, et une connexion peut même se figer sans se fermer : Chrome
annonce alors tout « parti » (`bufferedAmount` à 0) alors que rien n'arrive.
Constaté le 03/12/2026 : un vocal perdu après 70 s sans rien recevoir.

* Le relais **accuse réception** de l'audio (`ack {bytes}` toutes les 8000
  octets, et `ack {bytes, stop: true}` à la fin). Le téléphone sait ainsi ce
  qui est vraiment arrivé ; `ready` annonce `acks: true`.
* Le téléphone **garde toute la prise** en mémoire. Sans accusé pendant 6 s
  alors qu'il reste à envoyer, la connexion est jugée figée : il en ouvre une
  neuve et renvoie la prise entière (`start {retry: n}`, l'audio, `stop`),
  jusqu'à 3 fois. Pendant la prise, l'indication passe à « réseau coupé, envoi
  à la fin » et l'enregistrement continue.
* Le relais accepte qu'une nouvelle connexion du **même téléphone** reprenne la
  prise : il annule d'abord l'ancienne sur l'ordinateur ; ce qui traîne encore
  sur l'ancienne connexion n'est plus relayé, et sa fermeture n'annonce pas le
  téléphone hors ligne tant qu'une autre connexion reste ouverte.
* « Envoi… » affiche le pourcentage arrivé ; le délai d'attente de
  l'ordinateur (60 s) ne commence qu'une fois tout arrivé.
* Le journal du relais note chaque prise (début, fin ou refus, audio reçu,
  reprise, déconnexion) et les étapes vues par la page (`trace`), avec l'heure
  du téléphone : jamais le son ni le texte.

## Développement

```bash
cd relay
uv sync
uv run pytest
PORT=8080 uv run python -m vox_relay   # http://localhost:8080
```

Vox se branche sur un relais local en mettant
`"phone_relay_url": "ws://localhost:8080/ws"` dans `settings.json`.

## Déploiement

Application Coolify « Vox relais » (projet **Vox**, serveur VLED-Hebergement),
construite depuis ce dépôt public : branche `main`, dossier de base `/relay`,
`Dockerfile`, port 8080, domaine `vox.vled.fr` (le robot DNS crée l'entrée
Cloudflare tout seul). Le contrôle de santé est celui du `Dockerfile`
(`/healthz`) : l'image n'embarque ni curl ni wget, dont se sert celui de Coolify.

Le dépôt étant public et sans application GitHub, un `git push` ne redéploie
pas : après une modification de `relay/`, relancer **Deploy** dans Coolify.
Après une modification de la page, augmenter aussi `CACHE` dans `web/sw.js` et
`VERSION` dans `web/js/main.js` : les téléphones prennent la nouvelle version à
l'ouverture suivante.
