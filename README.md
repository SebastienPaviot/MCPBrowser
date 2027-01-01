# MCP Browser Bridge

**Hand your AI the controls of your real Chrome browser.**

📖 **Read the story behind this project on Medium: [I Gave My AI the Keys to My Real Chrome Browser](https://medium.com/@paviot.sebastien/i-gave-my-ai-the-keys-to-my-real-chrome-browser-cda045597b7b)**

![Chrome MV3](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP%20%2B%20stdio-6E56CF)
![Node](https://img.shields.io/badge/Node.js-%E2%89%A518-339933?logo=nodedotjs&logoColor=white)
![Dependencies](https://img.shields.io/badge/extension-0%20dependencies-brightgreen)
![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f)

A Chrome extension and an MCP server that let an AI (Claude Code, Claude Desktop, or any MCP client) **drive a Chrome tab like a human**: navigate, click, type, scroll, drag and drop, pick from lists, upload files, manage tabs and dialogs. The AI can also **see the page**: a list of interactive elements, screenshots (plain or annotated), text, HTML, the accessibility tree, the console and network requests.

> "Go to YouTube and play some long, slow music."
> "Speed the video up to 2×."
> "Go to Carrefour and add anchovies to my cart."
>
> The AI opens the tab, reads the page, clicks, and reports back what it did.

## Why this project

- **Your browser, your sessions.** No separate headless Chromium: the AI works in your own Chrome, with the accounts you are already signed in to, your cookies and your extensions.
- **Real input events.** Clicks, keystrokes and drag and drop go through the Chrome DevTools Protocol, so they are `isTrusted` events that sites treat like a human's.
- **A view of the page built for an AI.** A compact text `snapshot` with numbered refs, or an annotated screenshot where every clickable element carries its number.
- **Local or remote.** The bridge runs next to the browser or on a server, protected by a token.
- **Several browsers, never mixed up.** Name each computer or Chrome profile; the AI works in the one you chose and never switches by itself.

## Architecture

```
 AI (MCP client) ──HTTP /mcp or stdio──►  Node server (bridge)  ◄──WebSocket /ext──  Chrome extension ──CDP──► tab
```

A Chrome extension cannot open a network port by itself, so a small Node server acts as a bridge: it exposes the MCP server to AI clients, and the extension connects to it over a WebSocket. Actions go through the Chrome DevTools Protocol (`chrome.debugger`), so clicks and keystrokes are **real events** (`isTrusted = true`): they also work on React, Vue, hover menus, HTML5 drag and drop, and so on.

## Installation

### 1. The server (bridge)

Requires Node.js 18 or later.

```bash
cd server
npm install
npm start            # = node index.js
```

On startup the server prints:

```
MCP endpoint (HTTP) : http://127.0.0.1:8787/mcp   (header Authorization: Bearer <token>)
Extension WebSocket : ws://127.0.0.1:8787/ext
Token               : xxxxxxxxxxxxxxxx
```

The token is generated on first launch and saved in `~/.mcp-browser-bridge.json`. To print it again: `node index.js --show-token`.

> ⚠️ Started from a network share (SMB), Node can take tens of seconds to load its modules. Copy the `server/` folder to a local disk and run `npm install` there instead.

Options: `--port 8787`, `--host 127.0.0.1` (`0.0.0.0` for remote access), `--token <secret>`, `--allow <tools>`, `--browser <name>`, `--stdio`, `--no-telemetry`. The same settings are available as environment variables: `MCP_BROWSER_PORT`, `MCP_BROWSER_HOST`, `MCP_BROWSER_TOKEN`, `MCP_BROWSER_ALLOW`, `MCP_BROWSER_NAME` (for `--browser`).

`evaluate` and `get_cookies` are **off by default** (see [Opt-in tools](#opt-in-tools)). To turn them on: `node index.js --allow evaluate,get_cookies` (or `--allow all`, or `MCP_BROWSER_ALLOW=all`).

### 2. The extension

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder.
3. Click the extension's icon, paste the **token**, check the URL (`ws://127.0.0.1:8787/ext`), then click **Save & connect**.

Instead of pasting the token, you can create `extension/config.json` (`{"token": "<TOKEN>"}`, optionally with `"serverUrl"` and `"browserName"`). This file takes precedence over the popup settings; it is excluded from git because it holds the token.

The icon badge shows a green **ON** when the extension is connected. It reconnects on its own when the server restarts.

### 3. Connect an AI

**Claude Code** (HTTP):

```bash
claude mcp add --transport http browser http://127.0.0.1:8787/mcp --header "Authorization: Bearer <TOKEN>"
```

**Clients that start the server themselves** (stdio, for example Claude Desktop, in `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "browser": {
      "command": "node",
      "args": ["C:/path/to/server/index.js", "--stdio"]
    }
  }
}
```

In stdio mode the server also opens port 8787 for the extension, so do not run `npm start` on the same port as well. Only one copy can use the port: if a second client starts its own copy, every tool replies that the port is taken, and that copy takes over at the next call once the port is free. To share one browser between several clients, run the server once and connect them over HTTP.

For clients that cannot send a header, the token can also go in the URL: `http://host:8787/mcp?token=<TOKEN>`.

## Remote control

The bridge can run on a different machine from the browser (a VPS, for example):

- **Option A: bridge next to the browser.** Run `node index.js --host 0.0.0.0` on the machine that has Chrome, and the remote AI connects to `http://<ip>:8787/mcp`.
- **Option B: bridge on a server.** The bridge runs on the server, the AI connects to it locally, and the extension popup points to `wss://my-server/ext`.

Either way, **put the bridge behind HTTPS/WSS** (a Caddy or nginx reverse proxy, Cloudflare Tunnel, Tailscale…). The token is the only lock: anyone who has it controls your browser, including your cookies and signed-in sessions.

## Several browsers

Several browsers can use the same bridge: two computers, or two Chrome profiles (work and personal). Install the extension in each one, with the same server URL and token, and give each a **name** in the popup, for example `Work laptop`. Without a name, it shows up as something like "Google Chrome on Windows".

- **One browser connected:** nothing to do, the AI uses it.
- **Several connected:** the AI has to choose one with `select_browser` before it can act ("use my work laptop"). It gets an error rather than a guess, and each reply says which browser acted.
- **A session keeps its browser.** If that browser disconnects, the AI gets an error; it never moves to another one by itself. Two AI sessions can work in two browsers at the same time.

To lock a session to one browser, so that the AI cannot switch at all:

```bash
# for every client of this server
node index.js --browser "Work laptop"

# or for one client only, in its MCP URL
claude mcp add --transport http browser "http://127.0.0.1:8787/mcp?browser=Work%20laptop" --header "Authorization: Bearer <TOKEN>"
```

This avoids mix-ups; it is not an access control. Anyone with the token can connect without `?browser=` and reach every connected browser.

Both the server and the extension need version 1.2.0. Older extensions still work, but only one of them at a time.

## MCP tools

| Category | Tools |
|---|---|
| Tabs / navigation | `list_tabs`, `select_tab`, `new_tab`, `close_tab`, `navigate`, `go_back`, `go_forward`, `reload`, `resize_window` |
| See the page | `snapshot` (interactive elements with refs), `screenshot` (viewport, full page, one element, or `annotate` to number the elements on the image), `page_info`, `get_text`, `get_html`, `find_elements`, `accessibility_tree` |
| Act like a human | `click` (left, right, middle, double click, modifiers), `hover`, `type_text` (clear, submit, slow typing), `press_key` (keys and shortcuts: `Control+A`, `Shift+Tab`…), `scroll`, `drag`, `select_option`, `upload_file` (base64 content or local paths) |
| Synchronization | `wait_for` (selector, text, load, network idle, delay), `handle_dialog` (alert, confirm, prompt) |
| Developer tools | `console_logs`, `network_requests`, `response_body` |
| Opt-in (off by default) | `evaluate` (JavaScript in the page, `await` allowed), `get_cookies` |
| Browsers | `browser_status` (the browser and tab in use, the others connected), `select_browser` (not offered when the session is locked to one browser) |

### Opt-in tools

`evaluate` and `get_cookies` are not offered to the AI unless you start the server with `--allow`:

```bash
node index.js --allow evaluate             # only evaluate
node index.js --allow evaluate,get_cookies # both
node index.js --allow all                  # same as above
```

Why: the bridge works in your real, signed-in browser. On such a tab, these two tools can read session cookies (httpOnly ones included) and tokens kept in page state. If a page the agent visits carries a prompt injection, they are the shortest path from "the agent read a malicious page" to "your session left the machine". Turn them on for the sessions that need them, not by default.

The choice is made by whoever starts the server, not by the AI: a prompt-injected model cannot switch them on. When they are off, the server does not even list them to the client. The startup log shows which ones are on.

### Typical AI workflow

1. `snapshot` returns something like:
   ```
   [1] textbox[type=email] "Email" placeholder="you@x.com"
   [2] checkbox "Accept"
   [3] combobox "country" value="France" options=[France | Belgium]
   [5] button "Send"
   ```
2. Act with the refs: `type_text {ref:"1", text:"bob@example.com"}`, `click {ref:"2"}`, `select_option {ref:"3", values:["Belgium"]}`, `click {ref:"5"}`.
3. Every action returns the page state: new URL, newly opened tab, dialog that appeared…
4. `screenshot {annotate:true}` gives a visual view with the refs drawn on the page. In a viewport screenshot, one image pixel equals one CSS pixel, so its coordinates can be passed straight to `click {x, y}` (useful for a canvas or a cross-origin iframe). The reply names the element found at that point.

The snapshot also covers open shadow DOMs and same-origin iframes. Custom clickable elements (a `div` with `cursor:pointer`, `onclick`, `tabindex` or `draggable`) are detected too.

## Limitations

- Browser-internal pages (`chrome://…`, the Chrome Web Store) cannot be controlled: Chrome forbids it.
- The content of **cross-origin** iframes does not appear in the snapshot. You can still click and type in them with coordinates taken from a screenshot.
- While it is being controlled, Chrome shows the "… started debugging this browser" bar. If you close it, the extension reattaches on the next action. The popup's **Detach** button removes it.
- For a screenshot the tab is brought to the front, because a background tab is not rendered.
- Many models shrink images taller than about 2,500 px before reading them, so small text in a full-page screenshot can be misread. The reply warns when an image is that tall: use it for layout, and `get_text` or viewport screenshots to read.
- A click, typing or a drag on an element that something else covers (a cookie banner, a dialog) is refused after about a second, and the error names what is on top. To click what is on top on purpose, use coordinates.
- Clicks, typing and scrolling work in a background tab or a covered window: the page is made to render during the action and sees itself as visible for about 2 seconds longer. A minimized window is restored only if the page has no size yet.

## Security

The extension requests the `debugger` permission, which gives full control over tabs. Never expose the bridge without a token or without TLS, and only use MCP clients you trust. The popup shows the most recent actions. `evaluate` and `get_cookies` are off unless you start the server with `--allow` (see [Opt-in tools](#opt-in-tools)).

## Telemetry

To know whether the project is actually used, the extension and the server send a few **anonymous counts** to [GoatCounter](https://www.goatcounter.com/), an open-source, privacy-friendly analytics service. They are **on by default** and easy to turn off.

What is sent, and nothing else:

| Event | When |
|---|---|
| `/extension/install` | the extension is installed |
| `/extension/update/<version>` | the extension is updated |
| `/extension/active` | at most once a day, when the extension connects to a bridge |
| `/server/start` | the bridge server starts |

No URL you visit, no page content, no token, no host name, no browser name, no identifier. Like any web request, GoatCounter sees the IP address and browser user agent, which it uses for country and browser statistics without storing them as such.

To turn it off:

- **Extension:** untick **Send anonymous usage stats** in the popup.
- **Server:** start it with `--no-telemetry`, or set `MCP_BROWSER_TELEMETRY=0` or `DO_NOT_TRACK=1`.

## Project structure

```
extension/
  manifest.json      MV3, permissions: debugger, tabs, storage, alarms
  background.js      WebSocket connection, runs the tools through CDP
  page-helpers.js    code injected into the page: snapshot, refs, element lookup, text/HTML…
  popup.html/.js     settings (URL, token, browser name), controlled tab, activity log
server/
  index.js           MCP server (Streamable HTTP + stdio) and WebSocket bridge
```

## Author

Created by **Sébastien Paviot** ([@SebastienPaviot](https://github.com/SebastienPaviot)).

I write about this project and other AI experiments on Medium: [medium.com/@paviot.sebastien](https://medium.com/@paviot.sebastien).

## Feedback and ideas

Something broken, or a feature you would like? [Open an issue](https://github.com/SebastienPaviot/MCPBrowser/issues/new/choose). You need a free GitHub account, and issues are public.

## License

[MIT](LICENSE) © Sébastien Paviot

<img src="https://sebpaviot.goatcounter.com/count?p=/github/readme&t=GitHub%20README" alt="" width="1" height="1">
