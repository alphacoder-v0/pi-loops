// The browser page, as strings: the door an unauthorised browser gets, the icon, and the page itself.
// The page's style and script are files of their own (src/web/page.css, src/web/page.js), read here
// once at import, so the checks see the script as code. src/page-server.ts serves the strings.
import * as fs from "node:fs";

/** The rule applied before the first paint, in the page and in the Background view: the theme chosen on the page, `localStorage.theme`. */
export const THEME_SCRIPT = `try { var t = localStorage.getItem("theme"); if (t === "dark" || t === "light") document.documentElement.dataset.theme = t; } catch (e) {}\n`;

/**
 * What an unauthorised browser gets. Deliberately not the token: this is the request that has not
 * proved anything. Telling you where it lives costs an attacker nothing they did not already have
 * — reading the file needs your account — and saves you a search.
 */
export function renderDoor(pairFailed = false) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Pair this browser · pi-loops</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<style>
body{font:16px/1.5 system-ui,sans-serif;margin:0;background:Canvas;color:CanvasText;
  min-height:100vh;min-height:100svh;display:grid;grid-template-columns:minmax(0,1fr);place-items:center}
main{box-sizing:border-box;width:min(100%,31rem);padding:1.5rem}
h1{font-size:2rem;letter-spacing:-.04em;margin:0}
h2{font-size:1.1rem;margin:2rem 0 .5rem}
p{margin:.5rem 0 1rem}
code{font-size:.95em;font-weight:600;white-space:nowrap}
label{font-weight:600}
form div{display:flex;flex-wrap:wrap;gap:.6rem;margin-top:.4rem}
input,button{font:inherit;padding:.65rem;border:1px solid;border-radius:.4rem}
input{flex:1 0 7rem;min-width:0;letter-spacing:.25em;background:Canvas;color:CanvasText}
button{background:CanvasText;color:Canvas;padding-inline:1rem;cursor:pointer}
[role=status]:not(:empty){margin-bottom:1rem}
[role=alert]{border-inline-start:3px solid;padding-inline-start:.75rem}
@media (max-width:360px){main{padding:1rem}h2{margin-top:1rem}button{padding-inline:.65rem}}
</style>
<main>
<h1>pi-loops</h1>
<p>Pair this browser to open your conversations and follow your background tasks.</p>
<h2>This browser has not been here before.</h2>
<p>Using the computer that runs pi-loops? Run <code>pi-loops open</code> to sign in there.</p>
<p>On another device? Run <code>pi-loops pair</code> on that computer and enter the code here.</p>
<form method="get">
  <div role="status">${pairFailed
    ? `<span role="alert">That code did not work. Codes last up to ten minutes and work once.
    Run <code>pi-loops pair</code> again for a fresh code.</span>` : ""}</div>
  <label for="pair">Six-digit code</label>
  <div>
    <input id="pair" name="pair" inputmode="numeric" pattern="[0-9]{6}" required
           autocomplete="one-time-code" maxlength="6" placeholder="000000">
    <button>Pair browser</button>
  </div>
</form>
</main>
<script>
const statusLine = document.querySelector('[role="status"]');
const initialStatus = [...statusLine.childNodes];
document.querySelector("form").onsubmit = () => { statusLine.textContent = "Checking code…"; };
window.onpageshow = () => { statusLine.replaceChildren(...initialStatus); };
</script></html>`;
}

/** Maskable, so Android can crop it to whatever shape the launcher uses without eating the mark. */
export const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
<rect width="512" height="512" rx="96" fill="#111"/>
<g fill="none" stroke="#4ade80" stroke-width="34" stroke-linecap="round">
<path d="M150 190h212"/><path d="M212 190v148"/><path d="M300 190v112a36 36 0 0 0 62 24"/>
</g></svg>`;


/** The page as it is on disk now. `PAGE` is this at import; with `PI_LOOPS_PAGE_DEV=1` the server reads it per request. */
export function readPage() {
	const css = fs.readFileSync(new URL("./web/page.css", import.meta.url), "utf8");
	const script = fs.readFileSync(new URL("./web/page.js", import.meta.url), "utf8");
	return String.raw`<!doctype html>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#f2f2f7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#000000">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<script>
  // Before the first paint, which is the whole reason it is up here in a tag of its own rather
  // than with the rest of the script: applied any later, the page renders light and then blinks.
  ${THEME_SCRIPT}</script>
<title>pi-loops</title>
<style>
${css}</style>
<nav id="rail" aria-label="Views">
  <span class="logo" aria-hidden="true">pl</span>
  <button type="button" id="railList" class="on" title="Inbox" aria-label="Inbox"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v6H3v-6z"/></svg><span class="nd" id="railDot" hidden aria-hidden="true"></span></button>
  <button type="button" id="railChat" title="Conversation" aria-label="Conversation"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/></svg></button>
  <button type="button" id="drawer" title="Loops" aria-label="Show or hide the loops" aria-expanded="true"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12"/><path d="M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/></svg></button>
</nav>
<nav id="list" aria-label="Inbox">
  <div class="lhead">
    <div class="lrow"><select id="project" title="Project" aria-label="Project"></select>
      <details id="projectActions" class="project-actions" hidden><summary>Project actions</summary><div id="projectActionsBody"></div></details></div>
    <div class="lrow"><button type="button" id="watchFor">+ Watch for…</button>
      <button type="button" id="newConv">+ New conversation</button></div>
    <button type="button" id="loopsSummary" class="loops-summary" aria-controls="loops" aria-expanded="false" hidden></button>
  </div>
  <div class="lscroll" id="lscroll">
    <p id="pausedNote" class="lnote paused" role="status" hidden></p>
    <div id="failingNote" class="lnote paused" role="status" hidden></div>
    <p id="loopFilter" class="lnote" hidden></p>
    <div id="needsSlot"></div>
    <div id="cardsSlot"></div>
    <p id="allClear" class="lnote" hidden></p>
    <div id="convs"></div>
    <div id="startersSlot"></div>
  </div>
</nav>
<main>
  <header>
    <b id="title"></b>
    <select id="model" aria-label="Model" hidden></select>
    <select id="thinking" aria-label="Thinking level" title="Thinking level" hidden>
      <option value="off">Thinking: off</option><option value="minimal">Thinking: minimal</option><option value="low">Thinking: low</option><option value="medium">Thinking: medium</option><option value="high">Thinking: high</option><option value="xhigh">Thinking: xhigh</option><option value="max">Thinking: max</option>
    </select>
    <span class="grow">
      <span class="badge" id="queue" hidden></span>
      <span class="badge" id="cost" title="Conversation tokens and cost" hidden></span>
      <button id="expand" aria-label="Steps">▸<span class="lbl"> Steps</span></button>
      <span id="actions">
        <button id="reload">Reload</button>
        <button id="find" aria-label="Search this conversation">Find</button>
        <button id="undo" aria-label="Undo the last message" title="Take back your last message: pi forks the conversation before it and puts the message back in the composer" hidden>Undo</button>
        <button id="save" title="Export this conversation as HTML">Save</button>
        <button id="share">Share</button>
        <button id="compact" title="Summarize this conversation to free context" hidden>Compact</button>
        <button id="resume" title="Go back to an earlier conversation of this project" hidden>Resume</button>
        <button id="theme">Theme: system</button>
        <button id="notifyMe">Notifications</button>
        <button id="adddev" aria-label="Add a device">Add a device</button>
      </span>
      <span class="badge" id="status"></span>
      <button id="more" popovertarget="menu" title="Conversation actions" aria-label="Conversation actions">⋯</button>
    </span>
  </header>
  <button type="button" id="chatAttention" hidden></button>
  <div id="findbar" hidden><input id="findq" placeholder="search this conversation…" aria-label="search this conversation" ><span id="findn" class="notice"></span></div>
  <button id="stale" hidden></button>
  <section id="firstRun" hidden aria-labelledby="firstRunH">
    <h2 id="firstRunH">Loops work while you are away</h2>
    <p>A loop runs on a schedule in the background, keeps notes between runs, and puts what it finds in your inbox. Start with one of these, or describe your own.</p>
    <button type="button" id="firstRunWatch">Describe your own…</button>
  </section>
  <div id="feed" role="log" aria-live="polite" aria-label="Conversation"></div>
  <div id="composerWrap">
    <button type="button" id="newer" hidden>↓ Newer</button>
    <div id="queued" hidden aria-label="Queued for this conversation"></div>
    <div id="held" class="held" hidden role="status"></div>
    <div id="goalbar" class="held" hidden role="status"></div>
    <form id="composer">
    <div id="pop"></div>
    <div id="thumbs"></div>
    <div class="composer-row">
      <textarea id="input" placeholder="Message pi" aria-label="Message pi"></textarea>
      <button type="button" id="attach">Attach</button>
      <button type="submit" id="send" class="primary">Send</button>
      <button type="button" id="stop" hidden>Stop</button>
    </div>
    <input type="file" id="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" multiple hidden>
    </form>
  </div>
</main>
<aside id="loops" aria-label="Loops">
  <div><h2>Loops</h2><div id="activitySlot"></div>
    <div id="automationQueue" role="region" aria-label="Automation queue" hidden></div>
    <div id="auto"></div>
  </div>
  <details id="goalBox" hidden><summary>Goal</summary><div id="goal" class="notice"></div></details>
  <details id="runtimeBox"><summary>pi-loops</summary><div id="runtime" class="notice">—</div></details>
</aside>
<footer class="sbar" aria-label="Status"><a id="sbHost" href="/background"></a></footer>
<nav class="tabs" aria-label="Panes">
  <a href="#inbox" id="tabInbox"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 13h5l2 3h4l2-3h5"/><path d="M5 5h14l2 8v6H3v-6z"/></svg><span class="nd" id="tabDot" hidden aria-hidden="true"></span><span>Inbox</span></a>
  <a href="#chat" id="tabChat"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/></svg><span>Chat</span></a>
  <a href="#loops" id="tabLoops"><svg class="i" viewBox="0 0 24 24" aria-hidden="true"><path d="M17 2l3 3-3 3"/><path d="M4 11V9a4 4 0 0 1 4-4h12"/><path d="M7 22l-3-3 3-3"/><path d="M20 13v2a4 4 0 0 1-4 4H4"/></svg><span>Loops</span></a>
</nav>
<div id="scrim" hidden></div>
<div id="menu" popover role="dialog" aria-label="Conversation actions"><div id="menuBody"></div></div>
<dialog id="pairdlg" aria-labelledby="pairTitle" role="dialog">
  <h3 id="pairTitle">Add a device</h3>
  <select id="pairPick" aria-label="Which address to point that device at" hidden></select>
  <div id="pairQr" class="qr"></div>
  <div id="pairCode"></div>
  <div id="pairWhere" class="notice"></div>
  <menu><button id="pairClose" value="close">Close</button></menu>
</dialog>
<dialog id="detail" aria-labelledby="detailTitle" role="dialog">
  <h3 id="detailTitle"></h3><div id="detailBody"></div>
  <menu><button id="detailClose" value="close">Close</button></menu>
</dialog>
<dialog id="sessdlg" aria-labelledby="sessTitle" role="dialog">
  <h3 id="sessTitle">Earlier conversations</h3>
  <div id="sessBody"></div>
  <menu><button id="sessClose" value="close">Close</button></menu>
</dialog>
<dialog id="ask" aria-labelledby="askTitle" role="dialog"><form method="dialog">
  <h3 id="askTitle"></h3><pre id="askBody"></pre><div id="askWhy" class="notice" hidden></div><div id="askField"></div>
  <menu><button value="cancel">Cancel</button><button value="ok" class="primary" id="askOk">Approve</button></menu>
</form></dialog>
<dialog id="watch" aria-labelledby="watchTitle" role="dialog">
  <h3 id="watchTitle">Watch for…</h3>
  <div id="watchBody">
  <textarea id="watchText" rows="3" aria-label="What to watch for, and what to do" aria-describedby="watchHow" placeholder="A time or a thing to wait for, and what to do then"></textarea>
  <div id="watchHow">pi reads this in this conversation and shows you the watch it would set up. Nothing runs until you say yes.</div>
  <div id="watchEx"></div>
  <div id="watchStatus" class="notice" hidden></div>
  <div id="watchCards"></div>
  </div>
  <menu><button type="button" id="watchClose">Close</button>
    <button type="button" id="watchRead" class="primary">Read it</button></menu>
</dialog>
<script>
${script}</script>`;
}

export const PAGE = readPage();
