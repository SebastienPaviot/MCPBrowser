# MCP Browser Bridge

**Donnez à votre IA les commandes de votre vrai navigateur Chrome.**

![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%2B%20stdio-6E56CF)
![Node](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=nodedotjs&logoColor=white)
![Dépendances](https://img.shields.io/badge/extension-0%20d%C3%A9pendance-brightgreen)

Extension Chrome + serveur MCP qui permettent à une IA (Claude Code, Claude Desktop, ou tout client MCP) de **piloter un onglet Chrome comme un humain** : naviguer, cliquer, taper, faire défiler, glisser-déposer, choisir dans des listes, envoyer des fichiers, gérer les onglets et les boîtes de dialogue. L'IA peut aussi **voir la page** : liste des éléments interactifs, captures d'écran (annotées ou non), texte, HTML, arbre d'accessibilité, console et requêtes réseau.

> « Va sur YouTube et mets-moi une musique lente très longue. »
> « Passe la vidéo en ×2. »
> « Va sur Carrefour et ajoute des anchois à mon panier. »
>
> L'IA ouvre l'onglet, lit la page, clique, et répond avec ce qu'elle a fait.

## Pourquoi ce projet

- **Votre navigateur, vos sessions.** Pas de Chromium headless à part : l'IA travaille dans votre Chrome, avec vos comptes déjà connectés, vos cookies et vos extensions.
- **De vrais événements.** Clics, frappes et glisser-déposer passent par le Chrome DevTools Protocol : ce sont des événements `isTrusted`, que les sites traitent comme ceux d'un humain.
- **Une vue de la page pensée pour une IA.** Un `snapshot` texte compact avec des refs numérotées, ou une capture annotée où chaque élément cliquable porte son numéro.
- **Local ou à distance.** Le pont tourne à côté du navigateur ou sur un serveur ; il est protégé par un jeton.

## Architecture

```
 IA (client MCP) ──HTTP /mcp ou stdio──►  serveur Node (pont)  ◄──WebSocket /ext──  extension Chrome ──CDP──► onglet
```

Une extension Chrome ne peut pas ouvrir de port réseau elle-même. Le petit serveur Node sert donc de pont : il expose le serveur MCP aux IA, et l'extension s'y connecte en WebSocket. Les actions passent par le Chrome DevTools Protocol (`chrome.debugger`), donc les clics et les frappes sont de **vrais événements** (`isTrusted = true`) : ils marchent aussi sur React, Vue, les menus au survol, le glisser-déposer HTML5, etc.

## Installation

### 1. Le serveur (pont)

Il faut Node.js 18 ou plus récent.

```bash
cd server
npm install
npm start            # = node index.js
```

Au démarrage, le serveur affiche :

```
MCP endpoint (HTTP) : http://127.0.0.1:8787/mcp   (header Authorization: Bearer <token>)
Extension WebSocket : ws://127.0.0.1:8787/ext
Token               : xxxxxxxxxxxxxxxx
```

Le jeton est généré au premier lancement et enregistré dans `~/.mcp-browser-bridge.json`. Pour l'afficher à nouveau : `node index.js --show-token`.

> ⚠️ Lancé depuis un partage réseau (SMB), Node met plusieurs dizaines de secondes à charger ses modules. Mieux vaut copier le dossier `server/` sur un disque local et y lancer `npm install`.

Options : `--port 8787`, `--host 127.0.0.1` (`0.0.0.0` pour l'accès à distance), `--token <secret>`, `--stdio`. Les mêmes réglages existent en variables d'environnement : `MCP_BROWSER_PORT`, `MCP_BROWSER_HOST`, `MCP_BROWSER_TOKEN`.

### 2. L'extension

1. Ouvrir `chrome://extensions` et activer le **Mode développeur**.
2. Cliquer sur **Charger l'extension non empaquetée** et choisir le dossier `extension/`.
3. Cliquer sur l'icône de l'extension, coller le **jeton**, vérifier l'URL (`ws://127.0.0.1:8787/ext`), puis cliquer sur **Enregistrer & connecter**.

Au lieu de coller le jeton, on peut aussi créer `extension/config.json` (`{"token": "<TOKEN>"}`, et éventuellement `"serverUrl"`). Ce fichier prime sur les réglages du popup ; il est exclu de git car il contient le jeton.

Le badge de l'icône affiche **ON** en vert quand l'extension est connectée. Elle se reconnecte toute seule si le serveur redémarre.

### 3. Brancher une IA

**Claude Code** (HTTP) :

```bash
claude mcp add --transport http browser http://127.0.0.1:8787/mcp --header "Authorization: Bearer <TOKEN>"
```

**Clients qui lancent eux-mêmes le serveur** (stdio, par exemple Claude Desktop, dans `claude_desktop_config.json`) :

```json
{
  "mcpServers": {
    "browser": {
      "command": "node",
      "args": ["C:/chemin/vers/server/index.js", "--stdio"]
    }
  }
}
```

En mode stdio, le serveur ouvre aussi le port 8787 pour l'extension. Il ne faut donc pas lancer en plus `npm start` sur le même port.

Pour les clients qui ne peuvent pas envoyer d'en-tête, le jeton peut aussi passer dans l'URL : `http://hôte:8787/mcp?token=<TOKEN>`.

## Contrôle à distance

Le pont peut tourner sur une autre machine que le navigateur (un VPS, par exemple) :

- **Option A : pont près du navigateur.** On lance `node index.js --host 0.0.0.0` sur la machine qui a Chrome, et l'IA distante se connecte à `http://<ip>:8787/mcp`.
- **Option B : pont sur un serveur.** Le pont tourne sur le serveur, l'IA s'y connecte en local, et dans le popup de l'extension on met `wss://mon-serveur/ext`.

Dans les deux cas, **mettez le pont derrière du HTTPS/WSS** (reverse proxy Caddy ou nginx, Cloudflare Tunnel, Tailscale…). Le jeton est le seul verrou : quiconque l'a contrôle votre navigateur, cookies et sessions ouvertes compris.

## Outils MCP exposés

| Catégorie | Outils |
|---|---|
| Onglets / navigation | `list_tabs`, `select_tab`, `new_tab`, `close_tab`, `navigate`, `go_back`, `go_forward`, `reload`, `resize_window` |
| Voir la page | `snapshot` (éléments interactifs avec des refs), `screenshot` (viewport, page entière, un élément, ou `annotate` pour numéroter les éléments sur l'image), `page_info`, `get_text`, `get_html`, `find_elements`, `accessibility_tree` |
| Agir comme un humain | `click` (gauche, droit, milieu, double clic, modificateurs), `hover`, `type_text` (effacer, valider, frappe lente), `press_key` (touches et raccourcis : `Control+A`, `Shift+Tab`…), `scroll`, `drag`, `select_option`, `upload_file` (contenu base64 ou chemins locaux) |
| Synchronisation | `wait_for` (sélecteur, texte, chargement, réseau inactif, délai), `handle_dialog` (alert, confirm, prompt) |
| Outils de développement | `evaluate` (JavaScript dans la page, `await` autorisé), `console_logs`, `network_requests`, `response_body`, `get_cookies` |
| Diagnostic | `browser_status` |

### Boucle de travail typique pour l'IA

1. `snapshot` renvoie quelque chose comme :
   ```
   [1] textbox[type=email] "Email" placeholder="you@x.com"
   [2] checkbox "Accepter"
   [3] combobox "country" value="France" options=[France | Belgique]
   [5] button "Envoyer"
   ```
2. On agit avec les refs : `type_text {ref:"1", text:"bob@example.com"}`, `click {ref:"2"}`, `select_option {ref:"3", values:["Belgique"]}`, `click {ref:"5"}`.
3. Chaque action renvoie l'état de la page : nouvelle URL, onglet ouvert, boîte de dialogue apparue…
4. `screenshot {annotate:true}` donne une vue visuelle avec les refs dessinées sur la page. Dans une capture du viewport, 1 pixel de l'image vaut 1 pixel CSS : ces coordonnées peuvent servir directement pour `click {x, y}` (utile pour un canvas ou une iframe d'un autre domaine).

Le snapshot couvre aussi les shadow DOM ouverts et les iframes du même domaine. Les éléments cliquables « maison » (div avec `cursor:pointer`, `onclick`, `tabindex`, `draggable`) sont détectés.

## Limites

- Les pages internes (`chrome://…`, le Chrome Web Store) ne peuvent pas être pilotées : c'est une restriction de Chrome.
- Le contenu des iframes d'un **autre domaine** n'apparaît pas dans le snapshot. On peut quand même cliquer et taper dedans avec des coordonnées tirées d'une capture.
- Pendant le pilotage, Chrome affiche le bandeau « … a commencé à déboguer ce navigateur ». Si vous le fermez, l'extension se réattache à l'action suivante. Le bouton **Détacher** du popup le retire.
- Une seule extension (un seul navigateur) est connectée au pont à la fois : une nouvelle connexion remplace la précédente.
- Pour une capture, l'onglet est mis au premier plan, car un onglet en arrière-plan ne s'affiche pas.

## Sécurité

L'extension demande la permission `debugger`, qui donne un contrôle total des onglets. N'exposez jamais le pont sans jeton ni sans TLS, et n'utilisez que des clients MCP de confiance. Le popup affiche les dernières actions exécutées.

## Structure

```
extension/
  manifest.json      MV3, permissions : debugger, tabs, storage, alarms
  background.js      connexion WebSocket, exécution des outils via CDP
  page-helpers.js    code injecté dans la page : snapshot, refs, localisation, texte/HTML…
  popup.html/.js     réglages (URL, jeton), onglet contrôlé, journal d'activité
server/
  index.js           serveur MCP (Streamable HTTP + stdio) et pont WebSocket
```
