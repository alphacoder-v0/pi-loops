let TOKEN = "__TOKEN__";
const DEVICE_SECRET = "__DEVICE_SECRET__";
const DEVICE_KEY = "__DEVICE_KEY__";
let SESSION = "__SESSION__";
const PAGE_VERSION = "__VERSION__";
try {
  if (DEVICE_SECRET) localStorage.setItem(DEVICE_KEY, DEVICE_SECRET);
} catch (e) {
  // Storage blocked: this tab still works; the next load meets the door.
}
const tokenReady = TOKEN
	? Promise.resolve()
	: fetch("/c/" + SESSION + "/token", { method: "POST", headers: { "x-pi-web-device-secret": (() => { try { return localStorage.getItem(DEVICE_KEY) || ""; } catch (e) { return ""; } })() } })
			.then(async (r) => {
				const b = await r.json();
				if (b && typeof b.token === "string") TOKEN = b.token;
				else if (r.status === 401 || r.status === 403) location.reload();
			})
			.catch(() => setTimeout(() => location.reload(), 3000));
const api = (p, b) => {
	const send = () =>
		fetch(
			"/c/" + SESSION + p,
			b === undefined
				? { headers: { "x-pi-web-token": TOKEN } }
				: { method: "POST", headers: { "x-pi-web-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify(b) },
		);
	return (TOKEN ? send() : tokenReady.then(send)).then((r) => r.json()).catch((e) => ({ success: false, error: String(e), unreachable: true }));
};
if (location.pathname === "/" || location.search) history.replaceState(null, "", "/c/" + SESSION + "/" + (location.hash || ""));
const $ = (id) => document.getElementById(id);
const feed = $("feed"), statusEl = $("status");
const STREAM_PARK_MS = 15000;
const SEND_WATCHDOG_MS = 6000;
let state = {}, cwd = "", busy = false, atBottom = true, takesImages = true;
let proposedKeys = new Set();
let down = false;
let checkStream;

feed.addEventListener("scroll", () => {
  atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  if (atBottom) $("newer").hidden = true;
});
const scroll = () => {
  if (atBottom) {
    feed.scrollTop = feed.scrollHeight;
    $("newer").hidden = true;
  } else {
    $("newer").hidden = false;
  }
};

function plain(s) {
  return String(s ?? "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[[(][0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

const CAP = [null, 14, 26, 42, 62, 84, 106];
const TOTAL = [null, 26, 44, 70, 100, 134, 172];
const BLOCKS = [null, 1, 1, 1, 2, 2, 4];
const ECPB = [null, 10, 16, 26, 18, 24, 16];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34]];

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x = (x << 1) ^ (x & 0x80 ? 0x11d : 0);
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
}
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);

function generator(n) {
  let poly = [1];
  for (let i = 0; i < n; i++) {
    const next = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= mul(poly[j], EXP[i]);
    }
    poly = next;
  }
  return poly;
}

function ecc(data, n) {
  const gen = generator(n);
  const rest = new Uint8Array(data.length + n);
  rest.set(data);
  for (let i = 0; i < data.length; i++) {
    const factor = rest[i];
    if (!factor) continue;
    for (let j = 0; j < gen.length; j++) rest[i + j] ^= mul(gen[j], factor);
  }
  return rest.slice(data.length);
}

function bitsOf(text) {
  const bytes = new TextEncoder().encode(text);
  const bits = [];
  const push = (value, n) => { for (let i = n - 1; i >= 0; i--) bits.push((value >> i) & 1); };
  push(4, 4);
  push(bytes.length, 8);
  for (const b of bytes) push(b, 8);
  return { bits, length: bytes.length };
}

function encode(text) {
  const { bits, length } = bitsOf(text);
  const version = CAP.findIndex((c, i) => i > 0 && c >= length);
  if (version < 1) return undefined;
  const dataWords = TOTAL[version] - BLOCKS[version] * ECPB[version];
  for (let i = 0; i < 4 && bits.length < dataWords * 8; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0; words.length < dataWords; pad++) words.push(pad % 2 ? 0x11 : 0xec);

  const n = BLOCKS[version];
  const short = Math.floor(dataWords / n);
  const long = dataWords % n;
  const blocks = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const size = short + (i >= n - long ? 1 : 0);
    const data = Uint8Array.from(words.slice(at, at + size));
    at += size;
    blocks.push({ data, ec: ecc(data, ECPB[version]) });
  }
  const out = [];
  for (let i = 0; i < short + 1; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
  for (let i = 0; i < ECPB[version]; i++) for (const b of blocks) out.push(b.ec[i]);
  return { version, size: 17 + version * 4, words: out };
}


const FORMAT_MASK = 0x5412;

function formatBits(mask) {
  let value = (0b00 << 3) | mask;
  let rest = value << 10;
  for (let i = 4; i >= 0; i--) if ((rest >> (i + 10)) & 1) rest ^= 0x537 << i;
  return ((value << 10) | rest) ^ FORMAT_MASK;
}

function blank(size) {
  return { m: Array.from({ length: size }, () => new Int8Array(size).fill(-1)), size };
}

function place(grid, r, c, v) {
  grid.m[r][c] = v;
}

function finder(grid, r, c) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= grid.size || cc >= grid.size) continue;
      const edge = dr === -1 || dr === 7 || dc === -1 || dc === 7;
      const ring = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      place(grid, rr, cc, edge ? 0 : ring || core ? 1 : 0);
    }
  }
}

function reserveFormat(grid) {
  const s = grid.size;
  for (let i = 0; i < 9; i++) {
    if (grid.m[8][i] === -1) place(grid, 8, i, 0);
    if (grid.m[i][8] === -1) place(grid, i, 8, 0);
  }
  for (let i = 0; i < 8; i++) {
    place(grid, 8, s - 1 - i, 0);
    place(grid, s - 1 - i, 8, 0);
  }
  place(grid, s - 8, 8, 1);
}

function skeleton(version) {
  const grid = blank(17 + version * 4);
  const s = grid.size;
  finder(grid, 0, 0);
  finder(grid, 0, s - 7);
  finder(grid, s - 7, 0);
  for (let i = 8; i < s - 8; i++) {
    place(grid, 6, i, i % 2 === 0 ? 1 : 0);
    place(grid, i, 6, i % 2 === 0 ? 1 : 0);
  }
  for (const r of ALIGN[version]) {
    for (const c of ALIGN[version]) {
      if (grid.m[r][c] !== -1) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const ring = Math.max(Math.abs(dr), Math.abs(dc));
          place(grid, r + dr, c + dc, ring === 1 ? 0 : 1);
        }
      }
    }
  }
  reserveFormat(grid);
  return grid;
}

function fill(grid, words) {
  const bits = [];
  for (const w of words) for (let i = 7; i >= 0; i--) bits.push((w >> i) & 1);
  const s = grid.size;
  let at = 0;
  let up = true;
  for (let right = s - 1; right > 0; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < s; step++) {
      const row = up ? s - 1 - step : step;
      for (const col of [right, right - 1]) {
        if (grid.m[row][col] !== -1) continue;
        grid.m[row][col] = at < bits.length ? bits[at++] : 0;
      }
    }
    up = !up;
  }
}

const MASKS = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penalty(m, s) {
  let score = 0;
  for (let i = 0; i < s; i++) {
    for (const line of [m[i], m.map((row) => row[i])]) {
      let run = 1;
      for (let j = 1; j < s; j++) {
        if (line[j] === line[j - 1]) run++;
        else { if (run >= 5) score += run - 2; run = 1; }
      }
      if (run >= 5) score += run - 2;
    }
  }
  for (let r = 0; r < s - 1; r++) for (let c = 0; c < s - 1; c++) {
    const v = m[r][c];
    if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
  }
  const A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const matches = (line, at, pat) => pat.every((v, k) => line[at + k] === v);
  for (let i = 0; i < s; i++) {
    const row = m[i];
    const col = m.map((r) => r[i]);
    for (let j = 0; j + 11 <= s; j++) {
      for (const line of [row, col]) if (matches(line, j, A) || matches(line, j, B)) score += 40;
    }
  }
  let dark = 0;
  for (const row of m) for (const v of row) dark += v;
  score += Math.floor(Math.abs((dark * 100) / (s * s) - 50) / 5) * 10;
  return score;
}

function matrixWithMask(text, only) {
  const data = encode(text);
  if (!data) return undefined;
  const base = skeleton(data.version);
  const reserved = base.m.map((row) => Int8Array.from(row, (v) => (v === -1 ? 0 : 1)));
  fill(base, data.words);
  const s = base.size;

  let best;
  for (let mask = only ?? 0; mask < (only === undefined ? 8 : only + 1); mask++) {
    const m = base.m.map((row, r) => Int8Array.from(row, (v, c) => (reserved[r][c] ? v : v ^ (MASKS[mask](r, c) ? 1 : 0))));
    const bits = formatBits(mask);
    const at = (i) => (bits >> i) & 1;
    for (let i = 0; i < 6; i++) m[i][8] = at(i);
    m[7][8] = at(6);
    m[8][8] = at(7);
    m[8][7] = at(8);
    for (let i = 9; i < 15; i++) m[8][14 - i] = at(i);
    for (let i = 0; i < 7; i++) m[8][s - 1 - i] = at(i);
    for (let i = 7; i < 15; i++) m[s - 15 + i][8] = at(i);
    m[s - 8][8] = 1;
    const score = penalty(m, s);
    if (!best || score < best.score) best = { score, m, mask };
  }
  return { size: s, version: data.version, mask: best.mask, m: best.m };
}

const qrMatrix = (text) => matrixWithMask(text, undefined);


function safeHref(url) {
  const trimmed = String(url ?? "").trim();
  if (trimmed.includes("\u0000")) return "";
  return /^https?:\/\//i.test(trimmed) ? esc(trimmed) : "";
}

function filePath(url) {
  const trimmed = String(url ?? "").trim();
  if (!trimmed || trimmed.includes("\u0000")) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return "";
  return trimmed.replace(/^\.\//, "");
}

async function fileUrl(p) {
  const r = await api("/key", { for: "file", path: p });
  return r && r.key ? "/c/" + SESSION + "/file?path=" + encodeURIComponent(p) + "&key=" + r.key : "";
}

const fileImg = (p, alt) => '<img data-file="' + esc(p) + '" alt="' + esc(alt) + '">';
const fileLink = (p, inner) => '<a data-file="' + esc(p) + '" href="#" class="file">' + inner + "</a>";

async function openFile(p) {
  const u = await fileUrl(p);
  if (u) window.open(u, "_blank", "noopener");
}

const ONLY_A_PATH = /^(?:~\/|\.{0,2}\/)[^\s<>"']+\.(?:png|jpe?g|gif|webp|avif|svg|pdf|html?|txt|md|csv|json)$/i;

const PREVIEWABLE = /(^|[^\w\/~.-])((?:~\/|\.{0,2}\/)[^\s)<>"'，。；：]+\.(?:png|jpe?g|gif|webp|avif|svg|pdf|html?|txt|md|csv|json))(?=$|[^\w-])/gi;

function linkPathsInProse(html) {
  let depth = 0;
  return html
    .split(/(<[^>]*>)/)
    .map((part, i) => {
      if (i % 2) {
        if (/^<a\b/i.test(part)) depth++;
        else if (/^<\/a>/i.test(part)) depth = Math.max(0, depth - 1);
        return part;
      }
      if (depth) return part;
      return part.replace(PREVIEWABLE, (whole, before, p) => {
        const file = filePath(p);
        if (!file) return whole;
        const image = /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(p);
        return before + (image ? fileImg(file, p) : fileLink(file, esc(p)));
      });
    })
    .join("");
}

const RE_CODESPAN = /`([^`]+)`/g;
const RE_FENCE = /^\s*```(\w*)/;

function inlineMd(text) {
  const spans = [];
  let out = String(text).replace(RE_CODESPAN, (_, code) => {
    spans.push(code);
    return "\u0000" + (spans.length - 1) + "\u0000";
  });
  out = esc(out)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, alt, src) => {
      const safe = safeHref(src);
      if (safe) return '<img src="' + safe + '" alt="' + esc(alt) + '" loading="lazy">';
      const file = filePath(src);
      return file ? fileImg(file, alt) : whole;
    })
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (whole, label, href) => {
      const safe = safeHref(href);
      if (safe) return '<a href="' + safe + '" target="_blank" rel="noreferrer noopener">' + label + "</a>";
      const file = filePath(href);
      return file ? fileLink(file, label) : whole;
    });
  out = linkPathsInProse(out);
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => {
    const raw = String(spans[Number(i)] ?? "").trim();
    const file = ONLY_A_PATH.test(raw) ? filePath(raw) : "";
    if (!file) return "<code>" + esc(spans[Number(i)]) + "</code>";
    if (/\.(png|jpe?g|gif|webp|avif|svg)$/i.test(raw)) return fileImg(file, raw);
    return fileLink(file, "<code>" + esc(raw) + "</code>");
  });
}

function cells(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

function markdownToHtml(src) {
  const lines = String(src ?? "").split("\n");
  const html = [];
  const lists = [];
  let para = [];
  const flushPara = () => { if (para.length) { html.push("<p>" + inlineMd(para.join("\n")) + "</p>"); para = []; } };
  const closeList = () => html.push("</li></" + lists.pop().tag + ">");
  const flushList = () => { while (lists.length) closeList(); };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = RE_FENCE.exec(line);
    if (fence) {
      flushPara(); flushList();
      const body = [];
      for (i++; i < lines.length && !RE_FENCE.test(lines[i]); i++) body.push(lines[i]);
      html.push('<pre class="code"' + (fence[1] ? ' data-lang="' + esc(fence[1]) + '"' : "") + "><code>" + esc(body.join("\n")) + "</code></pre>");
      continue;
    }
    const head = /^(#{1,4})\s+(.*)$/.exec(line);
    if (head) { flushPara(); flushList(); html.push("<h" + (head[1].length + 2) + ">" + inlineMd(head[2]) + "</h" + (head[1].length + 2) + ">"); continue; }
    if (/^\s*([-*_])\s*\1\s*\1[-*_\s]*$/.test(line)) { flushPara(); flushList(); html.push("<hr>"); continue; }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) { flushPara(); flushList(); html.push("<blockquote>" + inlineMd(quote[1]) + "</blockquote>"); continue; }
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes("-")) {
      flushPara(); flushList();
      const aligns = cells(lines[i + 1]).map((c) => (/^:.*:$/.test(c) ? "center" : c.startsWith(":") ? "left" : c.endsWith(":") ? "right" : ""));
      const head = cells(line);
      const body = [];
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) body.push(cells(lines[i]));
      const cell = (tag, text, n) => "<" + tag + (aligns[n] ? ' style="text-align:' + aligns[n] + '"' : "") + ">" + inlineMd(text) + "</" + tag + ">";
      html.push(
        "<table><thead><tr>" + head.map((c, n) => cell("th", c, n)).join("") + "</tr></thead><tbody>" +
          body.map((r) => "<tr>" + r.map((c, n) => cell("td", c, n)).join("") + "</tr>").join("") +
          "</tbody></table>",
      );
      i--;
      continue;
    }
    const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      flushPara();
      const tag = item[1] ? "ul" : "ol";
      const indent = /^\s*/.exec(line)[0].replace(/\t/g, "    ").length;
      while (lists.length && indent < lists[lists.length - 1].indent) closeList();
      const top = lists[lists.length - 1];
      if (top && indent === top.indent && top.tag !== tag) closeList();
      const open = lists[lists.length - 1];
      if (open && indent <= open.indent) html.push("</li>");
      else { html.push("<" + tag + ">"); lists.push({ tag, indent }); }
      html.push("<li>" + inlineMd(item[3]));
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    para.push(line);
  }
  flushPara(); flushList();
  return html.join("");
}


function copyBtn(getText) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = "copy";
  b.title = "Copy this message";
  copyOnClick(b, getText);
  return b;
}

function copyOnClick(b, getText) {
  const label = b.textContent;
  b.onclick = async (e) => {
    e.stopPropagation();
    const text = getText();
    try {
      if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(text);
      else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.append(ta);
        ta.focus();
        ta.select();
        let ok = false;
        try { ok = document.execCommand("copy"); } finally { ta.remove(); }
        if (!ok) throw new Error("copy refused");
      }
      b.textContent = "copied";
    } catch (_) {
      b.textContent = "copy failed";
    }
    setTimeout(() => { b.textContent = label; }, 1400);
  };
}

function capped(text, n) {
  const chars = Array.from(String(text ?? ""));
  return chars.length > n ? chars.slice(0, n).join("") + "\n… (" + chars.length + " chars)" : chars.join("");
}

function plural(n, one, many) {
  return n + " " + (n === 1 ? one : many || one + "s");
}

function clipChars(text, n) {
  const chars = Array.from(String(text ?? ""));
  return chars.length > n ? chars.slice(0, n).join("") + "…" : chars.join("");
}

function mdInto(el, text) {
  el.raw = text;
  el.className = "md";
  el.innerHTML = markdownToHtml(plain(text));
  for (const img of el.querySelectorAll?.("img[data-file]") ?? []) {
    fileUrl(img.dataset.file)
      .then((u) => { if (u) img.src = u; })
      .catch(() => {});
  }
  for (const pre of el.querySelectorAll?.('pre.code[data-lang="html"]') ?? []) {
    const source = pre.textContent;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "preview";
    b.textContent = "preview";
    b.onclick = async () => {
      const r = await api("/preview", { html: source });
      if (!r.success) return row("err", "Error", r.error || "could not open a preview");
      const k = await api("/key", { for: "preview", path: r.id });
      if (!k.key) return row("err", "Error", k.error || "could not open a preview");
      window.open("/preview/" + r.id + "?key=" + k.key, "_blank", "noopener");
    };
    pre.append(b);
  }
}

function stamp(el) {
  const t = clock(Date.now());
  el.title = t;
  el.dataset.when = t;
  return el;
}

let failed;
function failedReply(why) {
  const text = plain(str(why)) || "the model call failed";
  if (failed && failed.text === text) {
    failed.el.textContent = text + " (tried " + ++failed.tries + " times)";
    return;
  }
  const el = row("err", "Error", text);
  failed = { el, text, tries: 1 };
}
function foldedBrief(text) {
  const whole = plain(text.replace(/^\[Trigger [^\]]*\] /, ""));
  const d = document.createElement("details");
  d.className = "brief";
  const s = document.createElement("summary");
  s.textContent = clipChars(whole.split(/(?<=[.:!?])\s|\n/)[0] || whole, 160);
  const all = document.createElement("div");
  all.textContent = whole;
  d.append(s, all);
  return d;
}
function row(cls, role, text) {
  failed = undefined;
  const el = document.createElement("div");
  el.className = "row " + cls;
  const b = document.createElement("span");
  const shared = role === "assistant" && toolGroup;
  if (role) {
    if (shared) {
      toolGroup.answerEl = b;
      if (!toolGroup.roleTag) {
        const name = document.createElement("span");
        name.className = "tag";
        name.textContent = role;
        const btn = copyBtn(() => {
          const a = (toolGroup && toolGroup.answerEl) ?? b;
          return a.raw ?? a.textContent ?? "";
        });
        toolGroup.summary.insertBefore(name, toolGroup.what);
        toolGroup.summary.insertBefore(btn, toolGroup.what);
        toolGroup.roleTag = name;
      }
    } else {
      const r = document.createElement("div");
      r.className = "role";
      const name = document.createElement("span");
      name.textContent = role;
      r.append(name);
      if (cls === "" || cls === "tool" || cls === "user") r.append(copyBtn(() => b.raw ?? b.textContent ?? ""));
      el.append(r);
    }
  }
  if (text) b.textContent = plain(text);
  el.append(b);
  if (!shared) endToolGroup();
  feed.append(stamp(el));
  scroll();
  if (saidRow(el)) drawStarters();
  return b;
}
const openCalls = [];

function argSummary(args) {
  if (typeof args === "string") return args;
  const o = args ?? {};
  for (const k of ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url", "id"]) {
    if (typeof o[k] === "string" && o[k]) return o[k];
  }
  const first = Object.values(o).find((v) => typeof v === "string" && v);
  return first ?? Object.keys(o).join(", ");
}

let toolGroup;

function toolGroupFor() {
  if (toolGroup && toolGroup.parentElement === feed) return toolGroup;
  const d = document.createElement("details");
  d.className = "row work";
  d.open = allOpen;
  const s = document.createElement("summary");
  const what = document.createElement("span");
  what.className = "what";
  s.append(what);
  d.append(s);
  d.what = what;
  d.summary = s;
  d.names = [];
  feed.append(stamp(d));
  toolGroup = d;
  return d;
}

function describeGroup(group, nowLine) {
  if (!group) return;
  const n = group.names.length;
  if (nowLine) {
    group.what.textContent = nowLine;
    return;
  }
  const unique = [...new Set(group.names)];
  group.what.textContent = plural(n, "step") + " · " + unique.slice(0, 4).join(", ") + (unique.length > 4 ? "…" : "");
}

function endToolGroup() {
  if (toolGroup) describeGroup(toolGroup, "");
  toolGroup = undefined;
}

let allOpen = remembered("work", "closed") === "open";

function setAllWork(open) {
  allOpen = open;
  remember("work", open ? "open" : "closed");
  for (const d of feed.querySelectorAll?.("details.work") ?? []) d.open = open;
  const b = $("expand");
  b.textContent = open ? "▾" : "▸";
  b.append(textEl("span", "lbl", " steps"));
}

const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp|avif)$/;

function imageOf(c) {
  const img = document.createElement("img");
  img.className = "shot";
  img.loading = "lazy";
  img.alt = "image";
  const type = IMAGE_TYPE.test(c.mimeType || "") ? c.mimeType : "image/png";
  img.src = "data:" + type + ";base64," + String(c.data).replace(/[^A-Za-z0-9+/=]/g, "");
  return img;
}

function toolRow(name, args, id, orphan) {
  const el = document.createElement("details");
  el.className = "row tool";
  const sum = document.createElement("summary");
  const what = document.createElement("span");
  what.className = "what";
  const state = document.createElement("span");
  state.className = "state";
  el.state = state;
  sum.append(what, state, copyBtn(() => [...el.querySelectorAll("pre")].map((x) => x.textContent).join("\n\n")));
  el.append(sum);
  const pre = document.createElement("pre");
  el.append(pre);
  el.what = what;
  el.setArgs = (a) => {
    what.textContent = clipChars(plain(name + "  " + argSummary(a)), 200);
    pre.textContent = plain(typeof a === "string" ? a : JSON.stringify(a ?? {}, null, 1));
  };
  el.setArgs(args);
  state.textContent = "running";
  const group = toolGroupFor();
  group.names.push(name);
  group.append(el);
  describeGroup(group, clipChars(plain(name + "  " + argSummary(args)), 120));
  if (!orphan) {
    openCalls.push({ id, name, el });
    if (openCalls.length > 100) openCalls.shift();
  }
  scroll();
  return el;
}

function claimCall(id, name) {
  let at = id ? openCalls.findIndex((c) => c.id === id) : -1;
  if (at === -1) at = openCalls.findIndex((c) => c.name === name);
  if (at === -1) return undefined;
  return openCalls.splice(at, 1)[0].el;
}

function endOpenCalls() {
  for (const c of openCalls) if (c.el.state.textContent === "running") c.el.state.textContent = "stopped";
  openCalls.length = 0;
  endToolGroup();
}

function toolResult(name, text, isError, id) {
  const el = claimCall(id, name) ?? toolRow(name || "tool", "", undefined, true);
  el.state.textContent = isError ? "error" : "";
  if (isError) el.classList.add("err");
  const pre = document.createElement("pre");
  pre.textContent = plain(capped(text, 8000));
  el.append(pre);
  scroll();
  return el;
}
function thinkRow() {
  const d = document.createElement("details");
  d.className = "row think";
  const s = document.createElement("summary");
  const label = document.createElement("span");
  label.textContent = "thinking";
  const peek = document.createElement("span");
  peek.className = "peek";
  s.append(label, peek);
  d.append(s);
  const p = document.createElement("pre");
  d.append(p);
  p.onGrow = () => {
    const text = p.textContent.replace(/\s+/g, " ").trim();
    peek.textContent = text ? " · " + clipChars(text, 90) : "";
    describeGroup(d.parentElement?.classList?.contains("work") ? d.parentElement : undefined, "thinking · " + clipChars(text, 90));
  };
  const group = toolGroupFor();
  group.names.push("thinking");
  group.append(d);
  scroll();
  return p;
}

let blocks = new Map();
const blockAt = (key, make) => { if (!blocks.has(key)) blocks.set(key, make()); return blocks.get(key); };
function grow(el, delta) {
  el.raw = (el.raw || "") + delta;
  el.textContent = plain(el.raw);
  el.onGrow?.();
}

function handle(ev) {
  switch (ev.type) {
    case "agent_start": busy = true; setStatus(); break;
    case "agent_end": busy = false; endOpenCalls(); setStatus(); refresh(); refreshList().catch(() => {}); watchTurnEnded(); break;
    case "message_start": blocks = new Map(); break;
    case "message_update": {
      const d = ev.assistantMessageEvent || {};
      if (d.type === "text_delta") grow(blockAt("t" + d.contentIndex, () => row("", "assistant", "")), d.delta);
      else if (d.type === "thinking_delta") grow(blockAt("k" + d.contentIndex, thinkRow), d.delta);
      else if (d.type === "toolcall_start") blockAt("c" + d.contentIndex, () => toolRow(d.toolName, "", d.toolCallId ?? d.id));
      else if (d.type === "toolcall_end" && d.toolCall) blocks.get("c" + d.contentIndex)?.setArgs(d.toolCall.arguments);
      break;
    }
    case "message_end":
      for (const [key, el] of blocks) if (key[0] === "t" && el.raw) mdInto(el, el.raw);
      if (ev.message && ev.message.role === "assistant") lastReply = (ev.message.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
      renderMessage(ev.message, true);
      break;
    case "send_failed": {
      const input = $("input");
      input.value = ev.text + (input.value ? "\n" + input.value : "");
      images = ev.images || []; drawThumbs(); autoGrow(); saveDraft();
      row("err", "Not sent", ev.error || "pi did not take it");
      refresh();
      break;
    }
    case "extension_ui_request": onAsk(ev); break;
    case "reread": void resync(plain(str(ev.why)) || "the conversation above was read again").catch(() => {}); break;
    case "entry_appended":
      if (ev.entry?.type === "custom" && ev.entry.customType === "pi-loops:view") renderMessage({ role: "pi-loops:view", id: ev.entry.id, title: ev.entry.data?.title, lines: ev.entry.data?.lines }, true);
      if (ev.entry?.type === "custom") refresh();
      break;
    case "compaction_end":
      if (ev.reason !== "manual") row("notice", "", compactionLine(ev.result, ev.aborted, ev.errorMessage, true));
      refresh();
      break;
    case "pi_exit": {
      busy = false;
      if (ev.asked) { setStatus(); break; }
      statusEl.textContent = "pi exited";
      const why = (ev.stderr || "").trim();
      const el = row("err", "pi exited" + (ev.signal ? " (" + ev.signal + ")" : ev.code == null ? "" : " (code " + ev.code + ")"), "");
      if (why) {
        const pre = document.createElement("pre");
        pre.textContent = plain(capped(why, 4000));
        el.parentElement.append(pre);
      } else {
        el.textContent = "it stopped without saying why";
      }
      scroll();
      break;
    }
  }
}

const drewLocally = [];
function alreadyDrawn(text) {
  const at = drewLocally.indexOf(text);
  if (at === -1) return false;
  drewLocally.splice(at, 1);
  return true;
}

const drawnViews = new Set();

function renderMessage(message, fromStream) {
  if (!message) return;
  const fail = message.role === "assistant" && message.stopReason === "error";
  if (!fail || (message.content || []).length) failed = undefined;
  if (message.role === "pi-loops:view") {
    if (message.id !== undefined) {
      if (drawnViews.has(str(message.id))) return;
      drawnViews.add(str(message.id));
    }
    const lines = Array.isArray(message.lines) ? message.lines.map(str) : [];
    row("notice view", "", capped([str(message.title), ...lines].join("\n"), 4000));
    return;
  }
  if (message.role === "user") {
    const text = typeof message.content === "string" ? message.content : (message.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    const imgs = typeof message.content === "string" ? 0 : (message.content || []).filter((c) => c.type === "image").length;
    const shown = text + (imgs ? "\n[" + plural(imgs, "image") + "]" : "");
    if (fromStream && watchReading && text === watchReading.text) watchReading.turn = true;
    saidFirst(text);
    if (fromStream && alreadyDrawn(shown)) return;
    if (text || imgs) {
      const body = row("user", "you", text);
      for (const c of Array.isArray(message.content) ? message.content : []) {
        if (c?.type === "image" && c.data) body.parentElement.append(imageOf(c));
      }
    }
  } else if (message.role === "toolResult") {
    const parts = Array.isArray(message.content) ? message.content : [message.content];
    const text = parts.map((c) => (typeof c === "string" ? c : (c?.text ?? ""))).join("");
    const el = toolResult(message.toolName || "tool", text, message.isError, message.toolCallId ?? message.id);
    for (const c of parts) if (c && c.type === "image" && c.data) el.append(imageOf(c));
    if ((message.toolName === "cron_create" || message.toolName === "new_trigger") && fromStream) watchResult(message);
  } else if (message.role === "custom" && message.customType === "pi-loops:turn") {
    if (message.display === false) return;
    const text = typeof message.content === "string" ? message.content : (message.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
    const recipe = /^recipe-/.test(str(message.details?.piLoopsRow?.id)) || /^\[Trigger recipe-/.test(text);
    const body = row("user", "pi-loops", recipe ? "" : text);
    if (recipe) {
      body.append(foldedBrief(text));
      body.raw = text;
    }
    for (const c of Array.isArray(message.content) ? message.content : []) {
      if (c?.type === "image" && c.data) body.parentElement.append(imageOf(c));
    }
  } else if (message.role === "custom") {
    if (message.display === false) return;
    const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    const shown = capped(text, 4000);
    if (toolGroup) {
      const el = document.createElement("div");
      el.className = "note";
      const name = document.createElement("div");
      name.className = "role";
      name.textContent = message.customType || "note";
      const body = document.createElement("span");
      body.textContent = plain(shown);
      el.append(name, body);
      toolGroup.append(el);
      toolGroup.names.push(message.customType || "note");
      describeGroup(toolGroup, clipChars(plain(shown), 120));
      scroll();
      return;
    }
    row("tool", message.customType || "custom", shown);
  } else if (message.role === "assistant" && !fromStream) {
    for (const c of message.content || []) {
      if (c.type === "text" && c.text) mdInto(row("", "assistant", ""), c.text);
      else if (c.type === "thinking" && c.thinking) {
        const p = thinkRow();
        p.textContent = plain(c.thinking);
        p.onGrow();
      }
      else if (c.type === "toolCall") toolRow(c.name, c.arguments, c.id).state.textContent = "";
    }
  }
  if (fail) failedReply(message.errorMessage);
}

function piQueue() {
  const q = state.queue || {};
  return [...(q.steering || []), ...(q.followUp || [])];
}

function setStatus() {
  const q = (state.requests || []).length + piQueue().length;
  const qe = $("queue");
  qe.hidden = !q;
  qe.textContent = "queued " + q + " ✕";
  qe.onclick = () => api("/queue/clear", {}).then(refresh);
  statusEl.textContent = busy && !down ? "working…" : "";
  $("stop").hidden = !busy;
  $("send").hidden = busy;
  $("send").disabled = down;
  const empty = !busy && !state.messageCount;
  for (const id of ["undo", "compact", "resume"]) $(id).hidden = empty;
  drawQueue();
}

function drawQueue() {
  const box = $("queued");
  const list = state.requests || [];
  const inPi = piQueue();
  box.hidden = !list.length && !inPi.length;
  box.innerHTML = "";
  if (box.hidden) return;
  const button = (label, title, onclick) => {
    const b = document.createElement("button");
    b.type = "button"; b.textContent = label; b.title = title; b.onclick = onclick;
    return b;
  };
  const cancel = (id) => () => api("/queue/cancel", { id }).then(refresh);
  const send = (id) => () => api("/queue/send", id === undefined ? {} : { id }).then(refresh);
  const sendHere = (id) => () => api("/queue/send-here", { id }).then(refresh);
  for (const q of list) {
    const line = document.createElement("div");
    const stuck = q.stuck;
    line.className = "qrow" + (q.offered ? " offered" : stuck ? " stuck" : "");
    const who = document.createElement("span");
    who.className = "m";
    who.textContent = q.offered ? "not sent before pi stopped" : stuck ? stuck.line : q.label;
    const what = document.createElement("span");
    what.className = q.offered ? "qtext full" : "qtext";
    what.textContent = q.text + (q.images ? " [" + plural(q.images, "image") + "]" : "");
    line.append(who, what);
    if (q.offered) line.append(button("send", "Send it now, from this page", send(q.id)), button("discard", "Forget it", cancel(q.id)));
    else if (stuck && stuck.button) line.append(button(stuck.button, "Take it out of the queue and send it to this page's pi, as before 0.24", sendHere(q.id)), button("✕", "Cancel this before it runs", cancel(q.id)));
    else line.append(button("✕", "Cancel this before it runs", cancel(q.id)));
    box.append(line);
  }
  for (const text of inPi) {
    const line = document.createElement("div");
    line.className = "qrow pi";
    const who = document.createElement("span");
    who.className = "m";
    who.textContent = "pi";
    const what = document.createElement("span");
    what.className = "qtext";
    what.textContent = String(text);
    line.append(who, what);
    box.append(line);
  }
}

const ESCAPES = { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" };
function esc(s) { return String(s ?? "").replace(/[<>&"']/g, (c) => ESCAPES[c]); }
function num(n) { return Number.isFinite(Number(n)) ? Number(n) : 0; }
function str(v) { return v === undefined || v === null ? "" : String(v); }

function safeText(v) { return esc(plain(str(v))); }

const openCards = new Set();
let hasLoopsHere = false;

const confirming = new Map();
const stopping = new Map();
const stopNote = new Map();
const tuneNote = new Map();
const wakeNote = new Map();
const stateNote = new Map();
const STOP_SLOW_MS = 8000;
document.addEventListener("click", (e) => {
  if (!confirming.size || (e && e.target && e.target.closest && e.target.closest(".loopx"))) return;
  confirming.clear();
  renderSidebar(state);
});

function rowButton(label, primary, onclick, act) {
  const b = inboxButton(label, act, primary);
  b.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    onclick();
  };
  return b;
}

function followStop(runId) {
  const tick = () => {
    const sent = stopping.get(runId);
    if (!sent) return;
    refresh().catch(() => {});
    if (Date.now() - sent.at <= STOP_SLOW_MS) setTimeout(tick, 1000);
  };
  setTimeout(tick, 1000);
}

async function sendStop(j, runId) {
  confirming.delete(runId);
  stopping.set(runId, { jobId: j.id, at: Date.now() });
  stopNote.delete(j.id);
  renderSidebar(state);
  const r = await inboxPost("/loops/stop", { runId });
  if (r.status === 200 && r.body && r.body.ok) followStop(runId);
  else {
    stopping.delete(runId);
    stopNote.set(j.id, r.body && r.body.finished ? "It finished before the stop reached it." : "Could not stop it: " + str(r.body && r.body.error || "no answer"));
  }
  renderSidebar(state);
}

async function sendTune(j, choice) {
  const key = j.suggestion && j.suggestion.key;
  if (!key) return;
  const r = await inboxPost("/loops/tune", { jobId: j.id, key, choice });
  tuneNote.set(j.id, r.status === 200 ? (choice === "keep" ? "Kept as it is." : str(r.body.line) + (r.body.nextAt ? " · next " + clock(r.body.nextAt) : r.body.due ? " · next run now" : "")) : r.status === 409 ? "The suggestion changed; here is the loop as it is now." : "Could not do that: " + str(r.body && r.body.error || "no answer"));
  refresh().catch(() => {});
}

async function sendWake(j) {
  const r = await inboxPost("/loops/wake", { jobId: j.id });
  wakeNote.set(j.id, r.status === 200 ? (r.body.removed ? "Removed. It runs on its schedule." : "The loop had set none.") : "Could not do that: " + str(r.body && r.body.error || "no answer"));
  refresh().catch(() => {});
}

async function sendState(j, enabled) {
  const r = await inboxPost("/loops/state", { jobId: j.id, enabled });
  stateNote.set(j.id, r.status === 200 ? (r.body.line === "already on" || r.body.line === "already paused" ? str(r.body.line) : enabled ? "Resumed." : "Paused.") : "Could not do that: " + str(r.body && r.body.error || "no answer"));
  refresh().catch(() => {});
}

function gateWords(g) {
  if (typeof g.failing === "string") return "Gate failing: " + str(g.failing) + "; it runs without the gate until it works";
  const command = str(g.command);
  const when = typeof g.since === "string" ? clock(g.since) : "";
  const changed = when ? " · last changed " + when : "";
  return "No model call while `" + command + "` says the same" + changed;
}

function wakeLine(text, j) {
  const line = document.createElement("span");
  line.className = "runline";
  const x = rowButton("✕", false, () => sendWake(j).catch(() => {}), "wake-clear");
  x.title = "Remove what the loop set";
  x.setAttribute("aria-label", "Remove what the loop set");
  line.append(textEl("span", "", text), x);
  return line;
}

function drawLoopRow(slot, j) {
  const name = str(j.name || j.id);
  const run = j.run && typeof j.run.runId === "string" ? j.run : undefined;
  for (const [runId, jobId] of confirming) if (jobId === j.id && (!run || run.runId !== runId)) { confirming.delete(runId); stopNote.set(j.id, "This run has finished."); }
  for (const [runId, sent] of stopping) if (sent.jobId === j.id && (!run || run.runId !== runId)) { stopping.delete(runId); stopNote.set(j.id, j.lastEnd && j.lastEnd.runId === runId && j.lastEnd.stoppedBy === "person" ? "Stopped by you." : "The run ended."); }
  if (run) {
    const line = document.createElement("span");
    line.className = "runline";
    line.append(textEl("span", "", "running " + ago(run.since)));
    const sent = stopping.get(run.runId);
    if (sent) line.append(textEl("span", "", Date.now() - sent.at > STOP_SLOW_MS ? "· stopping is taking longer than usual" : "· stopping…"));
    else if (!confirming.has(run.runId)) line.append(rowButton("Stop this run", false, () => { confirming.set(run.runId, j.id); stopNote.delete(j.id); renderSidebar(state); }, "stop"));
    slot.append(line);
    if (confirming.has(run.runId)) {
      const box = document.createElement("span");
      box.className = "confirm";
      box.append(textEl("span", "", "Stop this run of " + name + "? Its notes are not updated. " + (str(j.schedule).startsWith("once") ? "It will not run again by itself." : "The next run happens on schedule.")));
      const acts = document.createElement("span");
      acts.className = "acts";
      acts.append(rowButton("Stop it", true, () => sendStop(j, run.runId).catch(() => {}), "stop-confirm"), rowButton("Keep running", false, () => { confirming.delete(run.runId); renderSidebar(state); }, "stop-cancel"));
      box.append(acts);
      box.onclick = (e) => { e.preventDefault(); e.stopPropagation(); };
      slot.append(box);
    }
  }
  const note = stopNote.get(j.id);
  if (note) {
    const done = document.createElement("span");
    done.className = "confirm";
    done.append(textEl("span", "", note), rowButton("OK", false, () => { stopNote.delete(j.id); renderSidebar(state); }, "ok"));
    done.onclick = (e) => { e.preventDefault(); e.stopPropagation(); };
    slot.append(done);
  }
  if (j.wake && typeof j.wake.at === "string") slot.append(wakeLine("next wake " + clock(j.wake.at) + ', asked by the loop: "' + str(j.wake.note) + '"', j));
  if (j.quiet && typeof j.quiet.until === "string") slot.append(wakeLine("quiet until " + clock(j.quiet.until) + ', asked by the loop: "' + str(j.quiet.why) + '"', j));
  if (j.gate && typeof j.gate.command === "string") slot.append(textEl("span", "runline", gateWords(j.gate)));
  const woke = wakeNote.get(j.id);
  if (woke) { slot.append(textEl("span", "signal note", woke)); wakeNote.delete(j.id); }
  const changed = stateNote.get(j.id);
  if (changed) { slot.append(textEl("span", "signal note", changed)); stateNote.delete(j.id); }
  const g = j.signal;
  const said = g ? [
    num(g.findings30d) ? plural(num(g.findings30d), "finding") + " in 30 days" : "",
    num(g.claimed30d) ? num(g.claimed30d) + " claimed" : "",
    num(g.dismissed30d) ? num(g.dismissed30d) + " dismissed" : "",
    num(g.quietStreak) >= 3 && !j.lastError ? "no findings in the last " + num(g.quietStreak) + " runs" : "",
  ].filter(Boolean).join(" · ") : "";
  if (said && g && num(g.findings30d)) {
    const link = textEl("button", "signal count", said);
    link.type = "button";
    link.onclick = (e) => { e.preventDefault(); e.stopPropagation(); showLoopFindings(j); };
    slot.append(link);
  } else if (said) slot.append(textEl("span", "signal", said));
  const told = tuneNote.get(j.id);
  if (told) { slot.append(textEl("span", "signal note", told)); tuneNote.delete(j.id); }
  else if (j.suggestion && j.suggestion.key) {
    const acts = document.createElement("span");
    acts.className = "acts suggest";
    acts.append(rowButton(str(j.suggestion.label), false, () => sendTune(j, "apply").catch(() => {}), "tune"), rowButton("Keep", false, () => sendTune(j, "keep").catch(() => {}), "keep"));
    slot.append(acts);
  }
}

function runsLine(j) {
  const said = [j.running && !j.run ? "running" : "", j.next ? "next " + safeText(clock(j.next)) : ""].filter(Boolean).join(" · ");
  return said ? '<span class="m">' + said + "</span>" : "";
}

function renderSidebar(s) {
  const a = s.automation || {};
  const box = $("auto");
  if (!a.installed) { box.innerHTML = '<div class="notice">pi-loops not found in ' + safeText(a.dir || "") + "</div>"; }
  else {
    let html = "";
    for (const j of a.jobs) {
      const prompt = safeText(j.prompt);
      const named = typeof j.name === "string" && j.name !== "";
      const fired = [j.fired ? "last fired " + safeText(clock(j.fired)) : "", j.collapsed ? "skipped overlaps " + num(j.collapsed) : ""].filter(Boolean).join(" · ");
      const proposed = !j.enabled && !!(j.proposed || proposedKeys.has("schedule:" + str(j.id)));
      const off = down ? " disabled" : "";
      const verb = j.enabled ? '<button data-run="' + safeText(j.id) + '"' + off + ">run</button>"
        : proposed ? '<button data-answer="schedule:' + safeText(j.id) + '">Answer</button>'
        : '<button data-state="' + safeText(j.id) + '" data-on="1"' + off + ">Resume</button>";
      html += '<details class="card job' + (j.enabled ? "" : " off") + '" data-key="job:' + safeText(j.id) + '">' +
        '<summary><span class="t"><span class="nm"><b>' + safeText(j.label || j.name || j.id) + "</b>" +
        '<span class="m">' + safeText(j.schedule) + (j.stateful ? "" : " · in its conversation") + (j.enabled ? "" : proposed ? " · proposed" : " · disabled") +
        (num(j.failing) ? ' · <span class="bad">failing ×' + num(j.failing) + "</span>" : "") + "</span></span>" +
        verb + "</span>" +
        (named ? "" : '<span class="m peek">' + prompt + "</span>") +
        runsLine(j) +
        (j.lastError ? '<span class="m peek failing">' + safeText(j.lastError) + "</span>" : "") +
        (j.asleep ? '<span class="m dim">' + safeText(j.asleep) + "</span>" : "") +
        '<span class="m loopx" data-loopx="' + safeText(j.id) + '"></span>' +
        "</summary>" +
        '<div class="body">' +
        '<pre class="full">' + prompt + "</pre>" +
        '<button class="copy" data-copy="' + safeText(j.id) + '">copy</button>' +
        (j.enabled ? '<button data-state="' + safeText(j.id) + '" data-on="0"' + off + ">Pause</button>" : proposed ? "" : '<button data-run="' + safeText(j.id) + '"' + off + ">Run once</button>") +
        (fired ? '<div class="m">' + fired + "</div>" : "") +
        (j.lastError ? '<div class="m bad">' + safeText(j.lastError) + "</div>" : "") +
        "</div></details>";
    }
    for (const r of a.rules) {
      const when = str(r.condition);
      const cut = clipChars(when, 80);
      const ruleProposed = !r.enabled && !!(r.proposed || proposedKeys.has("rule:" + str(r.id)));
      html += '<details class="card rule' + (r.enabled ? "" : " off") + '" data-key="rule:' + safeText(r.id) + '">' +
        '<summary><span class="t">' + (ruleProposed ? '<span class="nm">' : "") + '<b>' + safeText(cut) + '</b><span class="m">' + (r.enabled ? "" : ruleProposed ? "proposed · " : "disabled · ") + (r.fireOnce ? "once" : "repeat") + "</span>" +
        (ruleProposed ? '</span><button data-answer="rule:' + safeText(r.id) + '">Answer</button>' : "") + "</span>" +
        (r.look ? '<span class="m looks" data-rulelook="' + safeText(r.id) + '"></span>' : "") +
        "</summary>" +
        '<div class="body">' +
        (cut !== when ? '<pre class="full">when ' + safeText(when) + "</pre>" : "") +
        '<pre class="full">→ ' + safeText(r.action) + "</pre>" +
        "</div></details>";
    }
    const jobsAway = num(a.elsewhere?.jobs);
    const rulesAway = num(a.elsewhere?.rules);
    if (jobsAway) html += '<div class="notice">+ ' + plural(jobsAway, "loop") + " in other projects</div>";
    if (rulesAway) html += '<div class="notice">+ ' + plural(rulesAway, "rule") + " in other projects</div>";
    const check = s.lastPoll || a.lastCheck;
    if (check) html += '<div class="notice">last check: ' + safeText(check.state || "") + " · " + esc(clock(check.at)) + "</div>";
    box.querySelectorAll("details[data-key]").forEach((d) => {
      if (d.open) openCards.add(d.dataset.key); else openCards.delete(d.dataset.key);
    });
    box.innerHTML = html;
    const none = !a.jobs.length && !a.rules.length;
    $("runtimeBox").hidden = none;
    hasLoopsHere = a.jobs.some((j) => j.stateful) || a.rules.length > 0;
    drawFailingNote(a.jobs);
    drawStrip();
    document.body.dataset.loops = none ? "none" : "some";
    loopCounts = { loops: a.jobs.length, rules: a.rules.length };
    drawLoopsSummary();
    if (none && document.body.dataset.pane === "loops") showPane("inbox");
    const slots = [...box.querySelectorAll("[data-loopx]")];
    for (const j of a.jobs) {
      const slot = slots.find((el) => el.dataset.loopx === str(j.id));
      if (slot) drawLoopRow(slot, j);
    }
    const looks = [...box.querySelectorAll("[data-rulelook]")];
    for (const r of a.rules) {
      const slot = r.look && looks.find((el) => el.dataset.rulelook === str(r.id));
      if (slot) slot.textContent = plain("waits for " + str(r.waitsFor) + " · " + (r.nextLookAt && clock(r.nextLookAt) ? "next look " + clock(r.nextLookAt) + " · " : "") + str(r.look));
    }
    box.querySelectorAll("details[data-key]").forEach((d) => {
      if (openCards.has(d.dataset.key)) d.open = true;
      d.addEventListener("toggle", () => {
        if (d.open) openCards.add(d.dataset.key); else openCards.delete(d.dataset.key);
      });
    });
    box.querySelectorAll("[data-run]").forEach((b) => (b.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      api("/trigger/immediate", { id: b.dataset.run });
    }));
    box.querySelectorAll("[data-answer]").forEach((b) => (b.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      showProposal(b.dataset.answer);
    }));
    box.querySelectorAll("[data-state]").forEach((b) => (b.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      sendState({ id: b.dataset.state }, b.dataset.on === "1").catch(() => {});
    }));
    box.querySelectorAll("[data-copy]").forEach((b) => {
      const card = b.closest?.("details[data-key]");
      b.type = "button";
      copyOnClick(b, () => card?.querySelector?.("pre.full")?.textContent ?? "");
    });
  }
  renderRuntime(s.runtime, s.automation);
  $("goalBox").hidden = !s.goal;
  $("goal").textContent = s.goal ? plain((s.goal.condition || "") + " — " + (s.goal.status || "") + " (" + (s.goal.iterations ?? 0) + ")") : "";
}

const detailLists = new Map();
let detailSeq = 0;

function detailKey(label, names) {
  const items = (names || []).filter(Boolean).map(String);
  if (!items.length) return undefined;
  const key = "d" + detailSeq++;
  detailLists.set(key, { title: label, items });
  return key;
}

function countOf(n, label, names) {
  const key = detailKey(label, names);
  if (!key) return num(n) + " " + esc(label);
  return '<button class="count" data-detail="' + key + '">' + num(n) + " " + esc(label) + "</button>";
}

function metrics(items) {
  const tileHtml = items.map(([label, n, names]) => {
    const inner = "<b>" + num(n) + "</b><span>" + esc(label) + "</span>";
    const key = detailKey(label, names);
    if (!key) return "<div>" + inner + "</div>";
    return '<button class="metric" data-detail="' + key + '">' + inner + "</button>";
  });
  return '<div class="metrics">' + tileHtml.join("") + "</div>";
}

function showDetail(key) {
  const d = detailLists.get(key);
  if (!d) return;
  $("detailTitle").textContent = plain(d.title) + " (" + d.items.length + ")";
  const body = $("detailBody");
  body.innerHTML = "";
  for (const item of d.items) {
    const line = document.createElement("div");
    line.className = "detail-row";
    line.textContent = plain(item);
    body.append(line);
  }
  $("detail").showModal();
}

function drawModels(catalog, current) {
  const picker = $("model");
  const key = catalog.length + "|" + (current ?? "");
  if (picker.dataset.n === key) return;
  picker.dataset.n = key;
  picker.innerHTML = "";
  const byProvider = new Map();
  for (const m of catalog) {
    if (!byProvider.has(m.provider)) byProvider.set(m.provider, []);
    byProvider.get(m.provider).push(m);
  }
  const label = (m) => {
    const bits = [m.name || m.id];
    if (m.contextWindow) bits.push(Math.round(m.contextWindow / 1000) + "k");
    if (m.images) bits.push("images");
    return bits.join(" · ");
  };

  const spec = (m) => m.provider + "/" + m.id;
  const known = new Map(catalog.map((m) => [spec(m), m]));

  if (current && !known.has(String(current))) {
    const g = document.createElement("optgroup");
    g.label = String(current).split("/")[0];
    g.append(new Option(String(current) + " (not in the catalog)", String(current)));
    picker.append(g);
  }

  const recent = remembered("models", "").split(",").filter(Boolean);
  const mine = recent.map((k) => known.get(k)).filter(Boolean).slice(0, 5);
  if (mine.length) {
    const g = document.createElement("optgroup");
    g.label = "recent";
    for (const m of mine) g.append(new Option(label(m), spec(m)));
    picker.append(g);
  }

  const currentProvider = current ? String(current).split("/")[0] : undefined;
  const order = [...byProvider.keys()].sort((a, b) => (a === currentProvider ? -1 : b === currentProvider ? 1 : 0));
  for (const provider of order) {
    const g = document.createElement("optgroup");
    g.label = provider;
    for (const m of byProvider.get(provider)) g.append(new Option(label(m), spec(m)));
    picker.append(g);
  }
}

function drawThinking(levels, current) {
  const picker = $("thinking");
  const list = (levels && levels.length ? levels : ["off", "minimal", "low", "medium", "high", "xhigh", "max"]).map(String);
  if (picker.dataset.levels !== list.join(",")) {
    picker.dataset.levels = list.join(",");
    picker.innerHTML = "";
    for (const l of list) picker.append(new Option("Thinking: " + l, l));
  }
  if (current) picker.value = current;
}

function renderRuntime(rt, auto) {
  const box = $("runtime");
  detailLists.clear();
  if (!rt) { box.textContent = "no snapshot yet"; return; }
  const dot = (state) => '<span class="dot ' + (state === "connected" ? "up" : state === "disabled" || state === "idle" ? "idle" : "down") + '"></span>';
  let html = "";
  for (const m of rt.mcp || []) {
    html += "<div>" + dot(m.state) + safeText(m.name) + " <span class=\"m\">" + safeText(m.state) + " · " + countOf((m.tools || []).length, "tools", m.tools) +
      (m.injects ? " · injects" : "") + (m.queued ? " · " + num(m.queued) + " queued" : "") + "</span></div>" +
      (m.lastError ? '<div class="m bad">  ' + safeText(str(m.lastError)) + "</div>" : "");
  }
  if (rt.mcpConfigError) html += '<div class="m bad">mcp.toml: ' + safeText(rt.mcpConfigError) + "</div>";
  const h = rt.hooks || {};
  html += metrics([
    ["hooks", h.count, h.events],
    ["tools", (rt.tools || []).length, rt.tools],
    ["mcp", (rt.mcp || []).length, (rt.mcp || []).map((m) => m.name)],
  ]);
  if (rt.poll) html += '<div class="m">last check ' + esc(clock(rt.poll.at)) + " · " + safeText(rt.poll.outcome || "") + "</div>";
  html += '<div class="m">snapshot ' + esc(clock(rt.at)) + " · v" + safeText(rt.version || "?") + "</div>";
  box.innerHTML = html;
  box.onclick = (e) => {
    const key = e.target?.closest?.("[data-detail]")?.dataset?.detail ?? e.target?.dataset?.detail;
    if (key) showDetail(key);
  };
}

function setDown(now) {
  if (down === now) return;
  down = now;
  setStatus();
  drawFrame(state);
  if (atBottom) feed.scrollTop = feed.scrollHeight;
  drawInbox();
  drawStarters();
  if (state.automation) renderSidebar(state);
  if (!down) refreshList().catch(() => {});
}

async function refresh() {
  const s = await api("/state");
  if (s.unreachable) return setDown(true);
  state = s;
  setDown(false);
  checkStream?.(state);
  checkAge(state);
  cwd = state.cwd || "";
  drawModels(state.modelCatalog || [], state.model?.label);
  if (state.model) $("model").value = state.model.label;
  drawThinking(state.thinkingLevels, state.thinkingLevel);
  $("model").hidden = $("thinking").hidden = false;
  const currentModel = (state.modelCatalog || []).find((m) => state.model && m.provider + "/" + m.id === state.model.label);
  takesImages = currentModel?.images !== false;
  $("attach").disabled = !takesImages;
  $("attach").title = takesImages ? "Attach images" : (state.model?.id || "this model") + " does not take images";
  busy = state.busy;
  setStatus();
  renderSidebar(state);
  drawFrame(state);
  markOpenRead();
  if (document.visibilityState === "visible" && Date.now() - listAt >= LIST_EVERY_MS) refreshList().catch(() => {});
  refreshActivity().catch(() => {});
  api("/stats").then((st) => {
    if (!st || st.error) return;
    const pct = st.contextUsage?.percent;
    const tokens = st.tokens?.total ?? 0;
    const cost = st.cost ?? 0;
    const spent = tokens >= 1000 || (tokens > 0 && cost >= 0.0005);
    $("cost").textContent = !spent ? "" : "$" + cost.toFixed(3) + " · " + (tokens < 1000 ? "<1k" : Math.round(tokens / 1000) + "k") + (pct == null ? "" : " · ctx " + Math.round(pct) + "%");
    $("cost").hidden = !$("cost").textContent;
  });
  for (const ask of state.pendingAsks || []) onAsk(ask);
}

const asked = new Set();
let showingAsk;
function onAsk(req) {
  if (req.method === "notify") { row("notice", "", req.message); return; }
  if (!["confirm", "select", "input", "editor"].includes(req.method)) return;
  if (asked.has(req.id) || showingAsk) return;
  asked.add(req.id);
  showingAsk = req.id;
  const dlg = $("ask");
  $("askTitle").textContent = plain(req.title || req.method);
  const text = String(req.message || "");
  const cut = text.indexOf("\n\n");
  const subject = cut === -1 ? text : text.slice(0, cut);
  const why = cut === -1 ? "" : text.slice(cut + 2).trim();
  $("askBody").textContent = plain(subject);
  const reason = $("askWhy");
  reason.textContent = plain(why);
  reason.hidden = !why;
  const field = $("askField");
  field.innerHTML = "";
  let input = null;
  if (req.method === "select") { input = document.createElement("select"); for (const o of req.options || []) input.append(new Option(o, o)); field.append(input); }
  if (req.method === "input" || req.method === "editor") {
    input = document.createElement("textarea");
    input.style.width = "100%"; input.rows = req.method === "editor" ? 8 : 2; input.value = req.prefill || "";
    field.append(input);
  }
  $("askOk").textContent = req.method === "confirm" ? "approve" : "ok";
  setTimeout(() => dlg.querySelector("menu button")?.focus(), 0);
  dlg.returnValue = "";
  dlg.showModal();
  const deadline = req.timeout > 0 ? Date.now() + req.timeout : undefined;
  let expired = false;
  const timer = deadline === undefined ? undefined : setTimeout(() => { expired = true; dlg.close(); }, req.timeout);
  dlg.addEventListener("close", () => {
    showingAsk = undefined;
    clearTimeout(timer);
    if (expired || (deadline !== undefined && Date.now() >= deadline)) {
      row("notice", "", (req.title || req.method) + " → timed out with no answer: refused");
      return;
    }
    const ok = dlg.returnValue === "ok";
    const answer = { id: req.id };
    if (!ok) answer.cancelled = true;
    else if (req.method === "confirm") answer.confirmed = true;
    else answer.value = input ? input.value : undefined;
    api("/ui-response", answer);
    row("notice", "", (req.title || req.method) + " → " + (ok ? "approved" : "declined"));
  }, { once: true });
}

let images = [];
function drawThumbs() {
  $("thumbs").innerHTML = "";
  images.forEach((im, i) => {
    // A visible ✕ rather than a tooltip: a finger cannot hover, so "click to remove" was a secret.
    const wrap = document.createElement("div");
    wrap.className = "thumb";
    const img = document.createElement("img");
    img.src = "data:" + im.mimeType + ";base64," + im.data;
    const x = document.createElement("button");
    x.type = "button";
    x.className = "x";
    x.textContent = "✕";
    x.title = "Remove this image";
    x.setAttribute("aria-label", "Remove this image");
    x.onclick = () => { images.splice(i, 1); drawThumbs(); };
    wrap.append(img, x);
    $("thumbs").append(wrap);
  });
}
const MAX_IMAGES = 10;

function addFile(file) {
  if (!file) return;
  if (images.length >= MAX_IMAGES) return row("notice", "", "up to " + MAX_IMAGES + " images per message; the rest were left out");
  if (!IMAGE_TYPE.test(file.type || "")) return row("notice", "", (file.type || "that file") + " is not an image this can send; attach PNG, JPEG, GIF, WebP or AVIF");
  const r = new FileReader();
  r.onload = () => { images.push({ type: "image", data: String(r.result).split(",")[1], mimeType: file.type }); drawThumbs(); };
  r.readAsDataURL(file);
}
for (const b of document.querySelectorAll("form#composer button")) {
  b.addEventListener("pointerdown", (e) => e.preventDefault());
}

$("attach").onclick = () => $("file").click();
$("file").onchange = (e) => { for (const f of e.target.files) addFile(f); e.target.value = ""; };
$("input").addEventListener("paste", (e) => {
  const pics = [...(e.clipboardData?.items || [])].filter((i) => i.type.startsWith("image/"));
  if (!pics.length) return;
  if (!takesImages) return void row("notice", "", (state.model?.id || "this model") + " does not take images; the paste was dropped");
  for (const item of pics) addFile(item.getAsFile());
});

$("composer").onsubmit = async (e) => {
  e.preventDefault();
  const input = $("input");
  let text = input.value.trim();
  if ((!text && !images.length) || down) return;
  input.value = ""; hidePop(); saveDraft(); autoGrow();
  if (text) { sentPrompts.push(text); if (sentPrompts.length > 200) sentPrompts.shift(); }
  promptIdx = -1;
  if (pageCommand(text)) return;
  saidFirst(text);
  atBottom = true;
  scroll();
  text = text.replace(/^\/session\s+(export|import)\b/i, (_m, sub) => "/session-" + sub.toLowerCase());
  const payload = { text, images };
  const shown = text + (images.length ? "\n[" + plural(images.length, "image") + "]" : "");
  if (!busy && !(state.requests || []).length) {
    row("user", "you", shown);
    drewLocally.push(shown);
    if (drewLocally.length > 20) drewLocally.shift();
  }
  images = []; drawThumbs();
  const slow = setTimeout(() => { statusEl.textContent = "still sending — if it never lands, close the other tabs of this address"; }, SEND_WATCHDOG_MS);
  let r;
  try {
    r = await api("/prompt", payload);
  } finally {
    clearTimeout(slow);
    if (statusEl.textContent.startsWith("still sending")) statusEl.textContent = busy ? "working…" : "";
  }
  if (!r.success) row("err", "Error", r.error || JSON.stringify(r));
  else if (r.elsewhere) row("notice", "", "open in a terminal: answered there");
  else if (r.aside) row("notice", "", "this page shows an older copy of this conversation: your message is answered once it reads the new one");
  else if (r.queued) refresh();
  refreshList().catch(() => {});
};
$("stop").onclick = () => api("/abort", {});

let findRows = [];
function clearFind() {
  for (const el of findRows) el.remove();
  findRows = [];
}
$("find").onclick = () => {
  const bar = $("findbar");
  bar.hidden = !bar.hidden;
  if (!bar.hidden) $("findq").focus();
  else closeFind();
};
function closeFind() {
  $("findbar").hidden = true;
  $("findn").textContent = "";
  clearFind();
}
let findTimer;
const FIND_SHOWN = 20;
const FIND_MAX = 50;
$("findq").oninput = () => {
  clearTimeout(findTimer);
  findTimer = setTimeout(async () => {
    const q = $("findq").value.trim();
    if (q.length < 2) { $("findn").textContent = ""; clearFind(); return; }
    const r = await api("/find", { q });
    if ($("findq").value.trim() !== q) return;
    const hits = r.hits || [];
    const count = hits.length >= FIND_MAX ? FIND_MAX + "+ hits" : plural(hits.length, "hit");
    $("findn").textContent = hits.length > FIND_SHOWN ? count + ", first " + FIND_SHOWN + " shown" : count;
    clearFind();
    findRows.push(row("notice", "", "find: " + q).parentElement);
    for (const h of hits.slice(0, FIND_SHOWN)) findRows.push(row("hit", h.role + " · " + clock(h.when), "…" + h.excerpt + "…").parentElement);
  }, 250);
};
$("findq").onkeydown = (e) => {
  if (e.key !== "Escape") return;
  e.preventDefault();
  closeFind();
};
$("undo").onclick = async () => {
  const from = SESSION;
  const r = await api("/undo", {});
  if (!r.success) return row("err", "Error", r.error || "cannot undo");
  if (r.data?.cancelled) return row("notice", "", "undo was cancelled by an extension");
  $("input").value = r.data?.text ?? "";
  saveDraft();
  if (SESSION === from && $("input").value) carryComposer = $("input").value;
  autoGrow();
  await resync($("input").value ? "forked from your last message — it is back in the composer" : "forked from your last message");
};
$("save").onclick = async () => {
  const r = await api("/export", {});
  row("notice", "", r.success ? "saved " + r.data.path : "export failed: " + (r.error || ""));
};
$("share").onclick = () => api("/share", {});


function compactionLine(result, aborted, errorMessage, automatic) {
  if (aborted) return "compaction aborted";
  if (!result) return "compaction failed: " + (errorMessage || "no reason given");
  const k = (n) => (n >= 1000 ? Math.round(n / 1000) + "k" : String(n));
  const before = result.tokensBefore, after = result.estimatedTokensAfter, cost = result.usage?.cost?.total;
  return (automatic ? "context compacted on its own" : "context compacted") +
    (before && after ? " · " + k(before) + " → " + k(after) : "") +
    (cost ? " · $" + cost.toFixed(3) : "");
}

async function compactNow(instructions) {
  const said = row("notice", "", instructions ? "compacting — " + instructions : "compacting…");
  const r = await api("/compact", instructions ? { instructions } : {});
  said.textContent = plain(compactionLine(r.success ? r.data : undefined, false, r.error, false));
  refresh();
}

let swapWhy = "";
let swapPending = false;

async function swap(call, body, why) {
  swapWhy = why;
  const note = row("notice", "", "switching…");
  swapPending = true;
  const r = await api(call, body);
  swapPending = false;
  const held = waiting.splice(0, waiting.length);
  if (r.success && !r.data?.cancelled && typeof r.sessionId === "string" && r.sessionId && r.sessionId !== SESSION) {
    carryComposer = null;
    moveTo(r.sessionId);
    waiting.push(...held);
    await resync(reloadReason());
    return;
  }
  for (const ev of held) applyEvent(ev);
  if (!r.success && typeof r.url === "string" && r.url.startsWith("/c/")) { swapWhy = ""; note.textContent = "open in another tab: going to it…"; location.assign(r.url + "#chat"); return; }
  if (!r.success) { swapWhy = ""; note.textContent = plain(r.error || "could not switch conversation"); return; }
  if (r.data?.cancelled) { swapWhy = ""; note.textContent = "an extension stopped the switch"; return; }
  refresh();
}

function pageCommand(text) {
  const m = /^\/(\w[\w-]*)\s*([\s\S]*)$/.exec(text.trim());
  if (!m) return false;
  const name = m[1].toLowerCase();
  const rest = m[2].trim();
  if (name === "session" && /^(export|import)\b/i.test(rest)) return false;
  if (name !== "clear" && name !== "new" && name !== "resume" && name !== "compact" && name !== "sessions" && name !== "session") return false;
  row("user", "you", text.trim());
  if (name === "compact") compactNow(rest);
  else if (name === "resume") openSessions();
  else if (name === "sessions") listSessionsHere();
  else if (name === "session") row("system", "session", "usage: /session export [path] [--exclude-triggers] | /session import <path>\n/sessions lists this project's sessions; the header shows this one's model, cost and context.");
  else newHere();
  return true;
}

async function listSessionsHere() {
  const r = await api("/sessions");
  const list = r.sessions || [];
  if (!list.length) return row("system", "sessions", "(no sessions for this project yet)");
  const lines = list.map((s) => {
    const when = clock(s.startedAt);
    const said = plain(s.name || s.first || "").replace(/\s+/g, " ");
    return String(s.id).slice(0, 16) + "  " + when + (s.current ? "  [this one]" : "") + "  " + clipChars(said, 80);
  });
  row("system", "sessions", lines.join("\n"));
}

$("compact").onclick = () => compactNow("");
function newHere() { swap("/session/new", {}, "new conversation — the one you left is in the list"); }

async function openSessions() {
  const body = $("sessBody");
  body.innerHTML = "";
  $("sessdlg").showModal();
  const r = await api("/sessions");
  const list = r.sessions || [];
  body.innerHTML = "";
  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "notice";
    empty.textContent = "no other conversations saved for this project yet";
    body.append(empty);
    return;
  }
  for (const s of list) {
    const b = document.createElement("button");
    b.className = "sess";
    if (s.current) b.disabled = true;
    const title = document.createElement("b");
    title.textContent = plain(s.name || s.first || "") || "(nothing said yet)";
    const meta = document.createElement("span");
    const when = clock(s.mtimeMs);
    const msgs = s.messages + (s.truncated ? "+" : "") + (s.messages === 1 && !s.truncated ? " message" : " messages");
    meta.textContent = [when, msgs, s.current ? "this conversation" : ""].filter(Boolean).join(" · ");
    b.append(title, meta);
    if (!s.current) {
      b.onclick = () => {
        $("sessdlg").close();
        swap("/session/switch", { file: s.file }, "back in: " + (s.name || s.first || "an earlier conversation"));
      };
    }
    body.append(b);
  }
}
$("resume").onclick = openSessions;
$("sessClose").onclick = () => $("sessdlg").close();
$("detailClose").onclick = () => $("detail").close();
$("model").onchange = async (e) => {
  const was = remembered("models", "").split(",").filter(Boolean);
  remember("models", [e.target.value, ...was.filter((m) => m !== e.target.value)].slice(0, 5).join(","));
  const r = await api("/model", { model: e.target.value });
  if (!r.success) row("err", "Error", r.error || "model not available — check credentials");
  refresh();
};
$("thinking").onchange = (e) => api("/thinking", { level: e.target.value }).then(refresh);


function qrSvg(q) {
  const quiet = 4;
  const span = q.size + quiet * 2;
  let rects = "";
  for (let r = 0; r < q.size; r++) {
    let run = 0;
    for (let c = 0; c <= q.size; c++) {
      if (c < q.size && q.m[r][c]) { run++; continue; }
      if (run) rects += '<rect x="' + (c - run + quiet) + '" y="' + (r + quiet) + '" width="' + run + '" height="1"/>';
      run = 0;
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + span + " " + span + '" shape-rendering="crispEdges" role="img" aria-label="Pairing code as a QR code">' +
    '<rect width="' + span + '" height="' + span + '" fill="#fff"/><g fill="#000">' + rects + "</g></svg>";
}

$("adddev").onclick = async () => {
  const r = await api("/pair", {});
  if (!r.success) { row("err", "Error", r.error || "could not make a pairing code"); return; }

  const thisWindow = location.origin + "/";
  const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(thisWindow);
  const candidates = (loopback ? [] : [{ url: thisWindow, via: "this window" }]).concat(r.addresses || []);
  if (candidates.length) $("pairCode").textContent = r.code;
  else { $("pairCode").textContent = ""; api("/pair", { cancel: true }); }

  const pick = $("pairPick");
  pick.innerHTML = "";
  for (const c of candidates) pick.append(new Option(c.url + " (" + c.via + ")", c.url));
  pick.hidden = candidates.length < 2;

  const draw = () => {
    const target = pick.value || candidates[0]?.url;
    const qr = target ? qrMatrix(target + "?pair=" + r.code) : undefined;
    $("pairQr").innerHTML = qr ? qrSvg(qr) : "";
    const where = $("pairWhere");
    where.innerHTML = "";
    if (target) {
      where.textContent = "Scan it, or open " + target + " on that device and type the code. Good for " +
        Math.round((r.expiresIn || 600) / 60) + " minutes, once.";
      return;
    }
    const setting = document.createElement("p");
    setting.append("and reload, or set ", textEl("code", "", "[page] host = \"0.0.0.0\""), " in config.toml and run");
    where.append(
      textEl("p", "", "This page answers only on this machine. To reach it from a phone, run"),
      commandLine("tailscale serve --bg " + (location.port || 80)),
      setting,
      commandLine("pi-loops restart"),
    );
  };
  pick.onchange = draw;
  draw();
  $("pairdlg").showModal();
};
function commandLine(command) {
  const line = document.createElement("div");
  line.className = "cmdline";
  const code = document.createElement("code");
  code.textContent = command;
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = "Copy";
  copyOnClick(b, () => command);
  line.append(code, b);
  return line;
}
function closePairing() {
  $("pairQr").innerHTML = "";
  $("pairCode").textContent = "";
  $("pairWhere").textContent = "";
  $("pairdlg").close();
  api("/pair", { cancel: true });
}
$("pairClose").onclick = closePairing;
$("pairdlg").addEventListener("close", () => { if ($("pairCode").textContent) closePairing(); });

for (const dlg of document.querySelectorAll("dialog")) {
  dlg.addEventListener("click", (e) => {
    if (e.target !== dlg) return;
    const r = dlg.getBoundingClientRect();
    const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (outside) dlg.close();
  });
}

const MENU_GROUPS = [
  ["Conversation", ["reload", "find", "undo", "save", "share", "compact", "resume"]],
  ["Settings", ["theme", "notifyMe", "adddev"]],
];
const PICKERS = ["model", "thinking"];
const offHeader = (el) => !el.getClientRects().length;
$("menu").addEventListener("beforetoggle", (e) => {
  if (e.newState !== "open") return;
  const body = $("menuBody");
  if (offHeader($("cost"))) body.append($("cost"));
  for (const [label, ids] of MENU_GROUPS) {
    const kept = [...(label === "Conversation" ? PICKERS : []), ...ids].map($).filter(offHeader);
    if (!kept.some((el) => !el.hidden)) continue;
    const group = document.createElement("section");
    group.className = "mgrp";
    group.append(textEl("h4", "", label), ...kept);
    body.append(group);
  }
  if (phone()) {
    $("menu").style.top = "";
    $("menu").style.right = "";
  } else {
    const r = $("more").getBoundingClientRect();
    $("menu").style.top = (r.bottom + 4) + "px";
    $("menu").style.right = (innerWidth - r.right) + "px";
  }
});
$("menu").addEventListener("toggle", (e) => {
  if (e.newState === "open") {
    [...$("menuBody").querySelectorAll(".mgrp > *")].find((control) => (control.tagName === "BUTTON" || control.tagName === "SELECT") && !control.hidden)?.focus();
    return;
  }
  if (e.newState !== "closed") return;
  const grow = document.querySelector("header .grow");
  for (const id of PICKERS) grow.parentElement.insertBefore($(id), grow);
  grow.insertBefore($("cost"), $("expand"));
  for (const [, ids] of MENU_GROUPS) $("actions").append(...ids.map($));
  $("menuBody").innerHTML = "";
});
$("menuBody").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") $("menu").hidePopover(); }, true);

function checkAge(s) {
  if (!s?.version || s.version === PAGE_VERSION || PAGE_VERSION === "__" + "VERSION__") return;
  const bar = $("stale");
  bar.hidden = false;
  bar.textContent = "This window is running v" + PAGE_VERSION + "; v" + s.version + " is installed. Reload to use it.";
}
$("stale").onclick = () => location.reload();

function remembered(key, fallback) {
  try {
    return localStorage.getItem(key) ?? fallback;
  } catch (_) {
    return fallback;
  }
}
function remember(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (_) {
    // Nothing worth saying: the preference simply does not outlive the tab.
  }
}


const draftKey = () => "pi-web-draft:" + SESSION;
let carryComposer = null;
function forgetDraft() {
  try {
    sessionStorage.removeItem(draftKey());
  } catch (_) {
    // Storage is blocked, so there is no draft to forget.
  }
}
function savedDraft() {
  try {
    const own = sessionStorage.getItem(draftKey());
    if (own) return own;
    const old = sessionStorage.getItem("pi-web-draft");
    if (old === null) return "";
    sessionStorage.removeItem("pi-web-draft");
    sessionStorage.setItem(draftKey(), old);
    return old;
  } catch (_) {
    return "";
  }
}
function saveDraft() {
  try {
    const text = $("input").value;
    if (text) sessionStorage.setItem(draftKey(), text);
    else sessionStorage.removeItem(draftKey());
  } catch (_) {
    // Nothing worth saying: the draft simply does not outlive a reload.
  }
}

function autoGrow() {
  const el = $("input");
  el.style.height = "auto";
  el.style.height = el.scrollHeight + (el.offsetHeight - el.clientHeight) + "px";
}

const THEMES = ["system", "light", "dark"];
function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "system") root.removeAttribute("data-theme");
  else root.setAttribute("data-theme", theme);
  $("theme").textContent = "Theme: " + theme;
}
let theme = remembered("theme", "system");
applyTheme(THEMES.includes(theme) ? theme : "system");
$("theme").onclick = () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  applyTheme(theme);
  remember("theme", theme);
};

const side = $("loops");
function applyPanel(hidden) {
  side.classList.toggle("hidden", hidden);
  $("drawer").setAttribute("aria-expanded", String(narrowDesk() ? side.classList.contains("open") : !hidden));
}
let panelHidden = remembered("panel", "shown") === "hidden";
let homePanelHidden = remembered("homePanel", "hidden") === "hidden";
applyPanel(panelHidden);
function atHome() { return document.body.dataset.pane === "inbox"; }
function narrowDesk() { return !!(window.matchMedia && window.matchMedia("(max-width:1100px)").matches); }
function applyPanelHere() {
  applyPanel(atHome() ? homePanelHidden : panelHidden);
  drawLoopsSummary();
}
function showLoopsRail() {
  if (narrowDesk()) return setDrawer(true);
  if (atHome() && homePanelHidden) {
    homePanelHidden = false;
    remember("homePanel", "shown");
  }
  applyPanelHere();
}
let loopCounts = { loops: 0, rules: 0 };
function drawLoopsSummary() {
  const el = $("loopsSummary");
  const some = loopCounts.loops + loopCounts.rules > 0;
  el.hidden = !(atHome() && some && (homePanelHidden || narrowDesk()));
  if (el.hidden) return;
  el.innerHTML = "";
  const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");
  const parts = [];
  if (loopCounts.loops) parts.push(plural(loopCounts.loops, "loop"));
  if (loopCounts.rules) parts.push(plural(loopCounts.rules, "rule"));
  el.append(spanOf("", parts.join(" · ")));
  if (failingHere.length) el.append(spanOf("bad", " · " + failingHere.length + " failing"));
  el.append(spanOf("chev", " ▸"));
  el.title = "Show the loops";
}
$("loopsSummary").onclick = () => showLoopsRail();
window.matchMedia?.("(max-width:1100px)")?.addEventListener?.("change", () => applyPanelHere());
function setDrawer(open) {
  side.classList.toggle("open", open);
  $("scrim").hidden = !open;
  $("drawer").setAttribute("aria-expanded", String(open));
}
$("scrim").onclick = () => setDrawer(false);

$("reload").onclick = () => location.reload();
$("expand").onclick = () => setAllWork(!allOpen);

$("newer").onclick = () => {
  atBottom = true;
  feed.scrollTop = feed.scrollHeight;
  $("newer").hidden = true;
};

$("drawer").onclick = (e) => {
  e.stopPropagation();
  if (window.matchMedia && window.matchMedia("(max-width:1100px)").matches) {
    setDrawer(!side.classList.contains("open"));
    return;
  }
  if (atHome()) {
    homePanelHidden = !homePanelHidden;
    remember("homePanel", homePanelHidden ? "hidden" : "shown");
  } else {
    panelHidden = !panelHidden;
    remember("panel", panelHidden ? "hidden" : "shown");
  }
  applyPanelHere();
};
feed.addEventListener("click", (e) => {
  setDrawer(false);
  const a = e && e.target && e.target.closest ? e.target.closest("a[data-file]") : null;
  if (!a) return;
  e.preventDefault();
  openFile(a.dataset.file).catch(() => {});
});

const pop = $("pop");
let completions = [], completionIdx = 0;
let popSeq = 0;
const hidePop = () => { popSeq++; pop.style.display = "none"; completions = []; };

async function updatePop() {
  const el = $("input");
  const upto = el.value.slice(0, el.selectionStart);
  const line = upto.split("\n").pop();
  const mine = ++popSeq;
  const r = await api("/complete", { text: line });
  if (mine !== popSeq) return;
  completions = r.items || [];
  if (!completions.length) return hidePop();
  completionIdx = 0;
  renderCompletions();
  pop.style.display = "block";
}
function renderCompletions() {
  pop.innerHTML = "";
  completions.forEach((it, i) => {
    const d = document.createElement("div");
    if (i === completionIdx) d.className = "sel";
    d.innerHTML = "<span>" + esc(it.value) + '</span><span class="h">' + esc(it.hint) + "</span>";
    d.onclick = () => accept(i);
    pop.append(d);
  });
}
function completionToken(it) {
  const el = $("input");
  const upto = el.value.slice(0, el.selectionStart);
  const nl = upto.lastIndexOf("\n") + 1;
  const from = it.replaceFrom !== undefined ? nl + it.replaceFrom : nl;
  return el.value.slice(from, el.selectionStart);
}
function accept(i) {
  const it = completions[i];
  const el = $("input");
  const upto = el.value.slice(0, el.selectionStart);
  const nl = upto.lastIndexOf("\n") + 1;
  const from = it.replaceFrom !== undefined ? nl + it.replaceFrom : nl;
  el.value = el.value.slice(0, from) + it.value + (it.value.endsWith("/") ? "" : " ") + el.value.slice(el.selectionStart);
  el.focus();
  hidePop();
  saveDraft();
  autoGrow();
}
const sentPrompts = [];
let promptIdx = -1;
let promptDraft = "";

let composing = false;
let composedAt = 0;
function trackComposition(el) {
  el.addEventListener("compositionstart", () => { composing = true; });
  el.addEventListener("compositionend", () => { composing = false; composedAt = Date.now(); });
}
trackComposition($("input"));
const midWord = (e) => composing || e.isComposing || e.keyCode === 229 || Date.now() - composedAt < 50;

$("input").onkeydown = (e) => {
  if (midWord(e)) return;
  if (!completions.length && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    const el = $("input");
    const before = el.value.slice(0, el.selectionStart);
    const after = el.value.slice(el.selectionStart);
    const atTop = !before.includes("\n");
    const atEnd = !after.includes("\n");
    if (e.key === "ArrowUp" && atTop && sentPrompts.length) {
      if (promptIdx === -1) promptDraft = el.value;
      promptIdx = Math.min(promptIdx + 1, sentPrompts.length - 1);
      el.value = sentPrompts[sentPrompts.length - 1 - promptIdx];
      autoGrow();
      e.preventDefault();
      return;
    }
    if (e.key === "ArrowDown" && atEnd && promptIdx >= 0) {
      promptIdx -= 1;
      el.value = promptIdx === -1 ? promptDraft : sentPrompts[sentPrompts.length - 1 - promptIdx];
      autoGrow();
      e.preventDefault();
      return;
    }
  }
  if (completions.length) {
    if (e.key === "ArrowDown") { e.preventDefault(); completionIdx = (completionIdx + 1) % completions.length; renderCompletions(); return; }
    if (e.key === "ArrowUp") { e.preventDefault(); completionIdx = (completionIdx - 1 + completions.length) % completions.length; renderCompletions(); return; }
    if (e.key === "Tab") { e.preventDefault(); accept(completionIdx); return; }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const it = completions[completionIdx];
      if (it && completionToken(it) === it.value) { hidePop(); $("composer").requestSubmit(); return; }
      accept(completionIdx);
      return;
    }
    if (e.key === "Escape") { hidePop(); return; }
  }
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); }
};
$("input").oninput = () => {
  const el = $("input");
  saveDraft();
  autoGrow();
  const line = el.value.slice(0, el.selectionStart).split("\n").pop();
  if (/(^\/[\w-]*$)|(@[^\s]*$)/.test(line)) updatePop(); else hidePop();
};

let seen = 0;
let epoch;
let resyncing = false;
let behind = 0;
const waiting = [];

function reloadReason() {
  const why = swapWhy || "this conversation started over or changed elsewhere — it was reloaded above";
  swapWhy = "";
  return why;
}

async function resync(why) {
  resyncing = true;
  feed.innerHTML = "";
  drawnViews.clear();
  toolGroup = undefined;
  openCalls.length = 0;
  blocks = new Map();
  asked.clear();
  firstSaid = "";
  const again = await api("/history");
  for (const m of again.messages || []) renderMessage(m, false);
  watchRedrawn();
  seen = again.seq ?? seen;
  epoch = again.epoch ?? epoch;
  row("notice", "", why);
  feed.scrollTop = feed.scrollHeight;
  resyncing = false;
  behind = 0;
  const held = waiting.splice(0, waiting.length);
  for (const ev of held) if (!(ev.seq && ev.epoch && ev.epoch !== epoch && ev.seq <= seen)) applyEvent(ev);
  refresh();
}

function moveTo(id) {
  const carry = carryComposer !== null && $("input").value === carryComposer;
  carryComposer = null;
  if (carry) forgetDraft();
  SESSION = id;
  history.replaceState(null, "", "/c/" + SESSION + "/" + (location.hash || ""));
  openTitle = "";
  firstSaid = "";
  drawTitle();
  if (carry) saveDraft();
  else $("input").value = savedDraft();
  autoGrow();
  $("input").focus();
  refreshList().catch(() => {});
}

function applyEvent(ev) {
  if (resyncing || swapPending) return void waiting.push(ev);
  if (ev.type === "page_moved" && ev.sessionId) moveTo(ev.sessionId);
  if (!ev.seq) return handle(ev);
  if (epoch && ev.epoch && ev.epoch !== epoch) {
    epoch = ev.epoch;
    seen = ev.seq;
    void resync(reloadReason()).catch(() => {});
    return;
  }
  if (ev.seq <= seen) return;
  if (ev.seq > seen + 1 && seen > 0) {
    seen = ev.seq;
    void resync("reconnected — the conversation above was reloaded").catch(() => {});
    return;
  }
  seen = ev.seq;
  handle(ev);
}

const LIST_EVERY_MS = 15000;
let listAnswer, listAt = 0, listSelection = { cwd: undefined };
const convRows = [];
let focusAt = 0;
const DOWN_LINE = "pi-loops stopped or cannot be reached. Reconnecting…";
const HELD_LINE = "Your terminal has this conversation. What you send here is answered there.";
const BESIDE_LINE = "A terminal has this conversation open, and this page's pi has no pi-loops: what you send here is answered here, beside the terminal.";
const PLACEHOLDER = $("input").placeholder || "Message pi";
const phone = () => !!(window.matchMedia && window.matchMedia("(max-width:760px)").matches);
const spanOf = (cls, text) => {
  const el = document.createElement("span");
  el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
};

const READ_SINCE_KEY = "pi-loops-read-since";
const readSince = (() => {
  try {
    const at = Number(localStorage.getItem(READ_SINCE_KEY));
    if (at > 0) return at;
    localStorage.setItem(READ_SINCE_KEY, String(Date.now()));
    return Date.now();
  } catch (_) {
    return Infinity;
  }
})();
function readMark(id) {
  try {
    return Number(localStorage.getItem("pi-loops-read:" + id)) || 0;
  } catch (_) {
    return Infinity;
  }
}
function isUnread(r) {
  if (r.holder === "terminal" || r.sessionId === SESSION) return false;
  const at = Date.parse(r.lastActivityAt);
  return Number.isFinite(at) && at > Math.max(readSince, readMark(r.sessionId));
}
let markedAt = 0;
function markOpenRead() {
  if (document.visibilityState !== "visible") return;
  markedAt = Date.now();
  try {
    localStorage.setItem("pi-loops-read:" + SESSION, String(markedAt));
  } catch (_) {
    // Nothing to do: without storage nothing is unread either.
  }
}

function ago(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return clock(iso).replace(/ \d\d:\d\d$/, "");
}

const HOLDER_TAGS = { terminal: "terminal", page: "open", background: "pi-loops" };
function holderTag(r) {
  let text = HOLDER_TAGS[r.holder] ?? "";
  if (r.open && r.holder !== "page") text = text ? text + " · open here" : "open here";
  if (!text) return undefined;
  const tag = spanOf("who", text);
  if (r.holder === "terminal" && r.delivers === false) tag.title = "A terminal has this conversation open but answers nothing sent to it (a one-shot run, or a window behind the file)";
  return tag;
}

const rowHref = (id) => "/c/" + encodeURIComponent(id) + "/" + "#chat";

function convRow(r) {
  const a = document.createElement("a");
  const id = str(r.sessionId);
  const current = id === SESSION;
  a.className = "conv" + (current ? " on" : "");
  a.href = rowHref(id);
  a.dataset.conv = id;
  if (current) a.setAttribute("aria-current", "page");
  const top = spanOf("ct");
  if (isUnread(r)) {
    const dot = spanOf("u");
    dot.title = "new since this browser last looked";
    top.append(dot);
  }
  const title = plain(str(r.title)).trim();
  top.append(Object.assign(document.createElement("b"), { textContent: title || id.slice(0, 13), title: title || id }));
  const tag = holderTag(r);
  if (tag) top.append(tag);
  const when = spanOf("when", ago(r.lastActivityAt));
  when.title = clock(r.lastActivityAt);
  top.append(when);
  a.append(top);
  const meta = spanOf("cm");
  if (num(r.needsYou)) {
    const need = spanOf("need", "⚑");
    need.title = "needs you";
    need.setAttribute("role", "img");
    need.setAttribute("aria-label", "needs you");
    meta.append(need);
  }
  if (r.goalWaiting === true) meta.append(spanOf("", "goal: waiting on you"));
  if (num(r.queued)) meta.append(spanOf("", "queued " + num(r.queued)));
  if (meta.children.length) a.append(meta);
  return a;
}

function drawProjects(projects, current) {
  const picker = $("project");
  const selectedCwd = str(current);
  const key = JSON.stringify([projects.map((p) => str(p.cwd)), selectedCwd]);
  const rebuild = picker.dataset.n !== key;
  if (rebuild) picker.innerHTML = "";
  const seen = new Set(), shared = new Set();
  for (const project of projects) {
    const n = projectName(project.cwd);
    if (seen.has(n)) shared.add(n);
    seen.add(n);
  }
  for (const [i, project] of projects.entries()) {
    const projectCwd = str(project.cwd);
    const name = projectName(projectCwd) + (shared.has(projectName(projectCwd)) ? " (" + projectName(projectParent(projectCwd)) + ")" : "");
    const label = name + (project.hasInboxFindings === true && projectCwd !== selectedCwd ? " · Open findings" : "");
    if (rebuild) {
      const option = new Option(label, projectCwd);
      option.title = plain(projectCwd);
      picker.append(option);
    } else {
      const option = picker.children[i];
      if (option.textContent !== label) option.textContent = label;
    }
  }
  if (rebuild) {
    picker.dataset.n = key;
    picker.value = selectedCwd;
    picker.title = plain(selectedCwd);
  }
}

function drawList() {
  const a = listAnswer;
  if (!a) return;
  drawProjects(Array.isArray(a.projects) ? a.projects : [], a.cwd);
  const rows = a.rows.filter((r) => r && typeof r === "object");
  const box = $("convs");
  const scroller = $("lscroll");
  const top = scroller.scrollTop;
  const focused = convRows.includes(document.activeElement) ? document.activeElement.dataset.conv : undefined;
  box.innerHTML = "";
  convRows.length = 0;
  const today = new Date().toDateString();
  const groupOf = (r) => (new Date(r.lastActivityAt).toDateString() === today ? "Today" : "Earlier");
  if (rows.length) box.append(Object.assign(document.createElement("h3"), { className: "grp", textContent: "Conversations" }));
  const grouped = new Set(rows.map(groupOf)).size > 1;
  let group;
  for (const r of rows) {
    const g = groupOf(r);
    if (grouped && g !== group) {
      group = g;
      box.append(Object.assign(document.createElement("h4"), { className: "grp sub", textContent: g }));
    }
    const el = convRow(r);
    box.append(el);
    convRows.push(el);
  }
  if (num(a.more)) box.append(Object.assign(document.createElement("div"), { className: "lnote", textContent: "+ " + num(a.more) + " older" }));
  const at = convRows.findIndex((el) => el.dataset.conv === (focused ?? SESSION));
  focusAt = at >= 0 ? at : 0;
  convRows.forEach((el, i) => (el.tabIndex = i === focusAt ? 0 : -1));
  if (focused && at >= 0) convRows[at].focus();
  scroller.scrollTop = top;
  const mine = rows.find((r) => r.sessionId === SESSION);
  if (mine && mine.title) openTitle = mine.title;
  drawTitle();
  drawInboxAttention();
}

function drawListError(why) {
  const box = $("convs");
  box.innerHTML = "";
  convRows.length = 0;
  box.append(Object.assign(document.createElement("div"), { className: "lnote", textContent: "The conversation list is not available" + (why ? ": " + plain(str(why)) : "") + ". This conversation still works." }));
}

async function refreshList() {
  listAt = Date.now();
  const selection = listSelection;
  if (!TOKEN) await tokenReady;
  if (selection !== listSelection) return;
  const inboxReady = refreshInbox().catch(() => {});
  const q = "?session=" + encodeURIComponent(SESSION) + (selection.cwd !== undefined ? "&cwd=" + encodeURIComponent(selection.cwd) : "");
  let body;
  try {
    body = await fetch("/conversations" + q, { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    return;
  }
  if (selection !== listSelection) return;
  if (!body || !Array.isArray(body.rows)) return drawListError(body && body.error);
  listAnswer = body;
  drawList();
  await inboxReady;
  if (selection !== listSelection) return;
  showOpenConversation();
  return true;
}

let inboxAnswer;
const inboxDone = new Map();
const cardParts = new Map();
let newsOpen = false;
const NEWS_SHOWN = 5;
let handledOpen = false;
let loopFilter;
function showLoopFindings(j) {
  loopFilter = { id: str(j.id), name: str(j.label || j.name || j.id) };
  if (document.body.dataset.pane !== "inbox") {
    if (history.pushState) history.pushState(null, "", "#inbox");
    showPane("inbox");
  }
  drawInbox();
  $("lscroll").scrollTop = 0;
}
const openBodies = new Set();
const CLAMP_CHARS = 180;
const openForms = new Map();
const REASON_MAX = 500;
const reasonOf = (choice, comment) => (choice && comment ? choice + ": " + comment : choice || comment);
const sending = new Set();
const formOf = (id) => {
  if (!openForms.has(id)) openForms.set(id, { open: false, choice: undefined, text: "", selStart: null, selEnd: null });
  return openForms.get(id);
};
function keepForms() {
  const active = document.activeElement;
  let focus;
  for (const [id, parts] of cardParts) {
    if (parts.disclosure?.open || openForms.has(id)) formOf(id).actionsOpen = !!parts.disclosure?.open;
    const f = openForms.get(id);
    if (f && parts.field) {
      f.text = str(parts.field.value);
      f.selStart = parts.field.selectionStart;
      f.selEnd = parts.field.selectionEnd;
    }
    if (parts.buttons.includes(active)) focus = { id, act: active.dataset.act, reason: active.dataset.reason };
    else if (active === parts.stat) focus = { id, act: "line" };
    else if (active === parts.card) focus = { id, act: "card" };
    else if (active && active === parts.newsBody?.button) focus = { id, act: "body" };
    else if (active && active === parts.moreSummary) focus = { id, act: "more-actions" };
  }
  return focus;
}
function restoreForms(focus, options) {
  if (!focus) return;
  const parts = cardParts.get(focus.id);
  if (!parts) return;
  if (focus.act === "line") {
    parts.stat.tabIndex = -1;
    return void parts.stat.focus(options);
  }
  if (focus.act === "body" && parts.newsBody && !parts.newsBody.button.hidden) {
    return void parts.newsBody.button.focus(options);
  }
  if (focus.act === "more-actions" && parts.moreSummary) return void parts.moreSummary.focus(options);
  if (focus.act === "card" || focus.act === "body") {
    parts.card.tabIndex = -1;
    return void parts.card.focus(options);
  }
  const control = parts.buttons.find((b) => b.dataset.act === focus.act && (focus.act !== "reason" || b.dataset.reason === focus.reason));
  if (!control) return;
  control.focus(options);
  if (focus.act === "comment") {
    const f = openForms.get(focus.id);
    if (typeof f?.selStart === "number" && typeof f?.selEnd === "number") {
      if (typeof parts.field.setSelectionRange === "function") parts.field.setSelectionRange(f.selStart, f.selEnd);
      else {
        parts.field.selectionStart = f.selStart;
        parts.field.selectionEnd = f.selEnd;
      }
    }
  }
}

function visibleInboxCards(list) {
  const visibleCards = [];
  if (list.scrollTop > 0) {
    const view = list.getBoundingClientRect();
    for (const [id, { card }] of cardParts) {
      if (card.hidden) continue;
      const rect = card.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > view.top && rect.top < view.bottom) {
        visibleCards.push({ id, offset: rect.top - view.top });
      }
    }
  }
  return visibleCards;
}
function restoreVisibleInboxCards(list, cards) {
  if (!cards.length) return;
  const top = list.getBoundingClientRect().top;
  for (const { id, offset } of cards) {
    const card = cardParts.get(id)?.card;
    if (!card || card.hidden) continue;
    const rect = card.getBoundingClientRect();
    if (rect.height <= 0) continue;
    const change = rect.top - top - offset;
    if (change !== 0) list.scrollTop += change;
    break;
  }
}

async function refreshInbox() {
  const selection = listSelection;
  if (!TOKEN) await tokenReady;
  refreshWatch().catch(() => {});
  const q = "?session=" + encodeURIComponent(SESSION) + (selection.cwd !== undefined ? "&cwd=" + encodeURIComponent(selection.cwd) : "");
  let body;
  try {
    body = await fetch("/inbox" + q, { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    return;
  }
  if (selection !== listSelection || !body || !Array.isArray(body.cards)) return;
  const list = $("lscroll");
  const visibleCards = visibleInboxCards(list);
  inboxAnswer = body;
  const listed = new Set([...body.cards, ...(Array.isArray(body.handled) ? body.handled : [])].map((c) => c && c.id));
  for (const [id, d] of inboxDone) if ((!listed.has(id) || d.open) && Date.now() - d.at > 60000) inboxDone.delete(id);
  for (const [p, st] of clearState) if (st.at && !st.pending && Date.now() - st.at > 60000) delete st.receipt;
  drawInbox();
  drawStarters();
  restoreVisibleInboxCards(list, visibleCards);
  if (state && state.automation) renderSidebar(state);
}

const inboxPost = (route, b) =>
  fetch(route, { method: "POST", headers: { "x-pi-web-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify(b) })
    .then(async (r) => ({ status: r.status, body: await r.json() }))
    .catch((e) => ({ status: 0, body: { error: String(e && e.message ? e.message : e) } }));

function textEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  el.textContent = plain(str(text));
  return el;
}

function inboxButton(label, act, primary) {
  const b = document.createElement("button");
  b.type = "button";
  if (act) b.dataset.act = act;
  if (primary) b.className = "primary";
  b.textContent = label;
  b.disabled = down;
  return b;
}

function originLabel(c) {
  if (c.rule) return "rule " + (c.rule.condition ? plain(str(c.rule.condition)) : str(c.rule.id).slice(0, 12));
  return (c.loop && (c.loop.label || c.loop.name)) || str(c.source).replace(/^cron:/, "");
}
function manyOrigins() {
  const cards = inboxAnswer && Array.isArray(inboxAnswer.cards) ? inboxAnswer.cards : [];
  return new Set(cards.map((c) => (c && c.rule && c.rule.id) || (c && c.loop && c.loop.id) || str(c && c.source))).size > 1;
}

function appendCardActions(card, reading, actions) {
  const acts = document.createElement("div");
  acts.className = "acts";
  if (reading) acts.append(reading);
  acts.append(...actions);
  card.append(acts);
}

function inboxCardEl(c, done, reopened) {
  const card = document.createElement("article");
  const decision = c.kind === "decision";
  const risky = decision && !!c.question && typeof c.question === "object" && c.status === "new";
  card.className = "icard" + (decision ? " decision" : " news") + (risky ? " risky" : "");
  card.dataset.inb = str(c.id);
  const head = document.createElement("div");
  head.className = "ih";
  if (decision) head.append(textEl("span", "flag", "⚑"));
  // A control-plane call (cron_remove and the like) has no command: the card names an action, not a command (#477).
  const shell = risky && c.question.command !== undefined;
  if (risky) head.append(textEl("span", "risk", shell ? "Risky command" : "Risky action"));
  head.append(textEl("b", "", c.headline));
  if (c.verified) {
    const v = textEl("span", "vf", "✓");
    v.title = "kept by the checker" + (c.verifiedReason ? ": " + plain(str(c.verifiedReason)) : "");
    head.append(v);
  }
  const when = textEl("span", "when", ago(c.createdAt));
  when.title = clock(c.createdAt);
  head.append(when);
  card.append(head);
  const q = decision && c.question && typeof c.question === "object" ? c.question : undefined;
  let newsBody;
  if (decision) {
    if (q && q.command !== undefined) {
      const cmd = document.createElement("div");
      cmd.className = "iq";
      cmd.append(textEl("code", "icmd", q.command));
      card.append(cmd);
    }
    const dl = document.createElement("dl");
    const rows = q ? [["Why it asks", q.reason]] : [["Waiting on", c.waits], ["If you don't", c.ifNot]];
    for (const [label, value] of rows) {
      if (!value) continue;
      dl.append(textEl("dt", "", label));
      dl.append(textEl("dd", "", value));
    }
    if (dl.children.length) card.append(dl);
    if (q) card.append(textEl("p", "approval-consequence", "The run continued without this action. " + (q.command !== undefined ? "Yes runs this command once, as written." : "Yes allows this action once, as written.")));
  } else if (c.body) {
    newsBody = appendNewsBody(card, c);
  }
  const answerable = (!done || reopened) && c.status === "new";
  if (manyOrigins()) card.append(textEl("div", "im", originLabel(c)));
  const yes = q ? (q.command !== undefined ? "Yes, run it once" : "Yes, allow it once") : decision ? "Yes, do it" : "Ask pi to investigate";
  const stat = textEl("div", "cstat", done || c.line || "");
  stat.setAttribute("role", "status");
  const parts = { card, newsBody, stat, buttons: [], why: undefined, field: undefined, options: [], submit: undefined, moreSummary: undefined, disclosure: undefined };
  if (answerable) {
    const no = inboxButton(decision ? "No…" : "Dismiss…", "no");
    const kept = openForms.get(c.id);
    stat.hidden = !!(kept?.open && inboxDone.get(c.id)?.withdrawn);
    no.setAttribute("aria-expanded", String(!!(kept && kept.open)));
    const actions = [inboxButton(yes, "claim", decision), no];
    const reading = c.hasTranscript ? [inboxButton("Open the run", "run")] : [];
    if (decision) {
      appendCardActions(card, undefined, [...actions, ...reading]);
    } else {
      const disclosure = document.createElement("details");
      disclosure.className = "news-actions";
      disclosure.open = !!kept?.actionsOpen;
      parts.disclosure = disclosure;
      parts.moreSummary = textEl("summary", "", "More actions");
      disclosure.append(parts.moreSummary, ...actions);
      appendCardActions(card, newsBody?.button, [...reading, disclosure]);
    }
    const offered = inboxAnswer && (decision && !q ? inboxAnswer.decisionChips : inboxAnswer.chips);
    const reasons = (Array.isArray(offered) ? offered : []).map((r) => str(r));
    const why = document.createElement("fieldset");
    why.className = "why";
    why.hidden = !(kept && kept.open);
    why.append(textEl("legend", "", decision ? "Why not? (optional)" : "Why dismiss it? (optional)"));
    const opts = document.createElement("div");
    opts.className = "opts";
    const options = reasons.map((r) => {
      const b = inboxButton(plain(r), "reason");
      b.dataset.reason = r;
      b.setAttribute("aria-pressed", String(!!kept && kept.choice === r));
      return b;
    });
    opts.append(...options);
    const field = document.createElement("input");
    field.type = "text";
    field.dataset.act = "comment";
    field.maxLength = REASON_MAX - Math.max(0, ...reasons.map((r) => r.length + 2));
    if (kept) field.value = kept.text;
    field.addEventListener("input", () => void (formOf(c.id).text = str(field.value)));
    trackComposition(field);
    const cmt = document.createElement("label");
    cmt.className = "cmt";
    cmt.append(textEl("span", "", "Comment"), field);
    const submit = inboxButton("Submit", "submit", true);
    const choices = document.createElement("div");
    choices.className = "choices";
    choices.append(submit, inboxButton("Cancel", "cancel"));
    why.append(opts, cmt, choices);
    why.addEventListener("keydown", (e) => onFormKey(c, e, parts));
    (parts.disclosure || card).append(why);
    parts.why = why;
    parts.field = field;
    parts.options = options;
    parts.submit = submit;
    parts.buttons = [...actions, ...reading, ...options, field, ...choices.children];
    card.addEventListener("click", (e) => onCardClick(c, e && e.target, parts));
  } else if (c.cancel && (!done || done === c.line)) {
    parts.buttons = [inboxButton("Cancel", "withdraw")];
    appendCardActions(card, newsBody?.button, parts.buttons);
    card.addEventListener("click", (e) => onCardClick(c, e && e.target, parts));
  } else if (newsBody) {
    card.append(newsBody.button);
  }
  if (sending.has(c.id)) for (const b of parts.buttons) b.disabled = true;
  card.append(stat);
  cardParts.set(c.id, parts);
  return card;
}

function appendNewsBody(card, c) {
  const p = textEl("p", "ib", c.body);
  card.append(p);
  if (str(c.body).length <= CLAMP_CHARS) return;
  p.id = "inbox-news-" + str(c.id);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "news-read";
  button.hidden = true;
  button.setAttribute("aria-controls", p.id);
  const draw = () => {
    const open = openBodies.has(c.id);
    p.className = "ib clamp" + (open ? " open" : "");
    button.textContent = open ? "Show less" : "Read more";
    button.setAttribute("aria-expanded", String(open));
  };
  const toggle = () => {
    if (!openBodies.delete(c.id)) openBodies.add(c.id);
    draw();
    measureNewsBodies();
  };
  draw();
  button.addEventListener("click", toggle);
  return { paragraph: p, button };
}

function measureNewsBodies() {
  const measured = [];
  for (const [id, parts] of cardParts) {
    if (!parts.newsBody) continue;
    const { paragraph, button } = parts.newsBody;
    const hidden = !openBodies.has(id) && !(paragraph.scrollHeight > paragraph.clientHeight + 1);
    if (button.hidden !== hidden) measured.push({ card: parts.card, button, hidden });
  }
  for (const { card, button, hidden } of measured) {
    if (hidden && document.activeElement === button) {
      card.tabIndex = -1;
      card.focus({ preventScroll: true });
    }
    button.hidden = hidden;
  }
}

let inboxResizeObserver;
function observeInboxSize() {
  if (inboxResizeObserver || typeof ResizeObserver !== "function") return;
  inboxResizeObserver = new ResizeObserver(measureNewsBodies);
  inboxResizeObserver.observe($("lscroll"));
}

function onCardClick(c, b, parts) {
  if (!b || !b.dataset || b.disabled) return;
  const act = b.dataset.act;
  if (act === "run") return void showRun(c.id).catch(() => {});
  if (act === "no") return parts.why.hidden ? openForm(c, parts) : closeForm(c, parts, false);
  if (act === "cancel") return closeForm(c, parts, true);
  if (act === "reason") {
    const f = formOf(c.id);
    f.choice = f.choice === b.dataset.reason ? undefined : b.dataset.reason;
    for (const o of parts.options) o.setAttribute("aria-pressed", String(o.dataset.reason === f.choice));
    return;
  }
  if (act === "submit") return submitForm(c, parts);
  if (act === "claim" || act === "withdraw") return void inboxAct(c, parts, act).catch(() => {});
}
const noButton = (parts) => parts.buttons.find((x) => x.dataset.act === "no");
function openForm(c, parts) {
  parts.why.hidden = false;
  formOf(c.id).open = true;
  parts.stat.hidden = !!inboxDone.get(c.id)?.withdrawn;
  const no = noButton(parts);
  if (no) no.setAttribute("aria-expanded", "true");
  (parts.options[0] || parts.field).focus();
}
function closeForm(c, parts, back) {
  parts.why.hidden = true;
  formOf(c.id).open = false;
  const no = noButton(parts);
  if (no) no.setAttribute("aria-expanded", "false");
  parts.stat.hidden = false;
  if (back && no) no.focus();
}
function onFormKey(c, e, parts) {
  if (!e || midWord(e)) return;
  if (e.key === "Escape") { e.preventDefault(); closeForm(c, parts, true); return; }
  if (e.key === "Enter" && e.target === parts.field) {
    e.preventDefault();
    if (!parts.submit.disabled) submitForm(c, parts);
  }
}
function submitForm(c, parts) {
  inboxAct(c, parts, "dismiss", reasonOf(formOf(c.id).choice, str(parts.field.value).trim())).catch(() => {});
}

function drawLoopFilter() {
  const note = $("loopFilter");
  note.hidden = !loopFilter;
  note.innerHTML = "";
  if (!loopFilter) return;
  const all = document.createElement("button");
  all.type = "button";
  all.className = "sm";
  all.textContent = "Show all";
  all.onclick = () => { loopFilter = undefined; drawInbox(); };
  note.append(spanOf("", loopFilter.name + "'s findings in this inbox"), all);
}
function drawInbox(nextFocus) {
  const needs = $("needsSlot");
  let slot = needs;
  const a = inboxAnswer;
  const focus = keepForms();
  const seenFocused = !!document.activeElement && !!document.activeElement.dataset && document.activeElement.dataset.act === "seen";
  const olderFocused = document.activeElement?.dataset?.act === "more";
  const toggleFocused = !!document.activeElement && document.activeElement.className === "grpt";
  cardParts.clear();
  needs.innerHTML = "";
  $("cardsSlot").innerHTML = "";
  seenLines = 0;
  if (!a) { drawProjectActions(); drawInboxAttention(); return; }
  const only = (c) => !loopFilter || c.loop?.id === loopFilter.id;
  const cards = a.cards.filter((c) => c && typeof c === "object" && typeof c.id === "string" && only(c));
  drawLoopFilter();
  drawProjectActions(a);
  const listed = new Set([...cards, ...(Array.isArray(a.handled) ? a.handled : [])].map((c) => c && c.id));
  for (const id of openForms.keys()) if (!listed.has(id)) openForms.delete(id);
  for (const id of openBodies) if (!listed.has(id)) openBodies.delete(id);
  const handledAll = (Array.isArray(a.handled) ? a.handled : []).filter((c) => c && typeof c.id === "string" && only(c));
  const byId = new Map([...handledAll, ...cards].map((c) => [c.id, c]));
  const rootOf = (c) => {
    const root = typeof c.re === "string" && c.re !== c.id ? byId.get(c.re) : undefined;
    return root && root.re === undefined ? root.id : undefined;
  };
  const replies = new Map();
  for (const c of [...cards, ...handledAll]) {
    const root = rootOf(c);
    if (root !== undefined && !(replies.get(root) || []).some((r) => r.id === c.id)) replies.set(root, [...(replies.get(root) || []), c]);
  }
  const w = newWindow(a);
  const listedIds = new Set(cards.map((c) => c.id));
  const threadInWindow = (c, window) => isNew(c, window) || (replies.get(c.id) || []).some((r) => listedIds.has(r.id) && isNew(r, window));
  const threadNew = (c) => !!w && threadInWindow(c, w);
  const at = (c) => Date.parse(c.createdAt);
  const lastAt = (c) => Math.max(at(c), ...(replies.get(c.id) || []).filter((r) => listedIds.has(r.id)).map(at));
  const newestFirst = (list) => list.map((c, i) => [c, i, lastAt(c)]).sort((x, y) => (y[2] - x[2]) || (y[1] - x[1])).map(([c]) => c);
  let seenButton;
  const line = () => {
    const [el, mark] = seenLineEl(seenLines === 0, w?.cwd);
    if (mark) seenButton = mark;
    seenLines++;
    slot.append(el);
  };
  const roots = cards.filter((c) => c.kind === "decision" && rootOf(c) === undefined);
  const isApproval = (c) => !!c.question && typeof c.question === "object";
  const decisions = [...newestFirst(roots.filter(isApproval)), ...newestFirst(roots.filter((c) => !isApproval(c)))];
  const news = newestFirst(cards.filter((c) => c.kind !== "decision" && rootOf(c) === undefined));
  const shown = new Set();
  const group = (label) => {
    const g = textEl("h3", "grp", label);
    slot.append(g);
    return g;
  };
  const addReplies = (root, hidden) => {
    for (const r of replies.get(root.id) || []) {
      if (shown.has(r.id)) continue;
      shown.add(r.id);
      const d = inboxDone.get(r.id);
      const el = inboxCardEl(r, (d && d.line) || r.line, !!(d && d.open));
      el.className += " reply";
      el.hidden = !!hidden;
      slot.append(el);
    }
  };
  const add = (c) => {
    shown.add(c.id);
    const d = inboxDone.get(c.id);
    slot.append(inboxCardEl(c, d && d.line, !!(d && d.open)));
    addReplies(c);
  };
  const proposals = loopFilter ? [] : inboxProposalRecs();
  if (decisions.length || proposals.length) group("Needs you");
  const d0 = decisions.findIndex(threadNew);
  decisions.forEach((c, i) => { if (i === d0) line(); add(c); });
  for (const rec of proposals) slot.append(rec.card);
  slot = $("cardsSlot");
  if (news.length) group("News");
  const n0 = news.findIndex(threadNew);
  const marked = seenState.get(a.cwd);
  const markedWindow = marked?.keepNewsFrom !== undefined && marked.at
    ? { from: marked.keepNewsFrom, to: Date.parse(marked.at) }
    : undefined;
  const lastVisible = news.reduce((last, c, i) => (threadNew(c) || (markedWindow && threadInWindow(c, markedWindow)) ? i : last), -1);
  const folded = newsOpen ? 0 : Math.max(0, news.length - Math.max(NEWS_SHOWN, lastVisible + 1));
  news.slice(0, news.length - folded).forEach((c, i) => { if (i === n0) line(); add(c); });
  let olderButton;
  if (folded) {
    olderButton = inboxButton("Show " + folded + " older", "more");
    olderButton.onclick = () => {
      newsOpen = true;
      drawInbox({ id: news[news.length - folded].id, act: "card" });
    };
    slot.append(olderButton);
  } else if (num(a.more)) slot.append(textEl("div", "lnote", "+ " + num(a.more) + " older"));
  const handled = handledAll.filter((c) => !shown.has(c.id) && rootOf(c) === undefined);
  const handledIds = new Set(handled.map((c) => c.id));
  const doneHere = [...inboxDone.values()].filter((d) => d.cwd === a.cwd).map((d) => d.card).filter((c) => !shown.has(c.id) && !handledIds.has(c.id));
  const handledCards = newestFirst([...handled, ...doneHere]);
  if (handledCards.length) {
    const h = document.createElement("h3");
    h.className = "grp";
    const t = textEl("button", "grpt", "Handled");
    t.type = "button";
    t.setAttribute("aria-expanded", String(handledOpen));
    t.onclick = () => {
      handledOpen = !handledOpen;
      drawInbox();
    };
    h.append(t);
    slot.append(h);
    if (toggleFocused) t.focus({ preventScroll: true });
  }
  const fresh = (id) => {
    const d = inboxDone.get(id);
    return !!d && Date.now() - d.at <= 60000;
  };
  const live = (c) => !!c.cancel || fresh(c.id) || (replies.get(c.id) || []).some((r) => r.status === "new" || !!r.cancel || fresh(r.id));
  for (const c of handledCards) {
    const d = inboxDone.get(c.id);
    if (!handledIds.has(c.id)) {
      const el = inboxCardEl(c, d.line);
      el.hidden = !handledOpen && !fresh(c.id) && !c.cancel;
      slot.append(el);
      continue;
    }
    shown.add(c.id);
    const hidden = !handledOpen && !live(c);
    const el = inboxCardEl(c, d && !d.claim && !d.open ? d.line : c.line || (d && d.line));
    el.hidden = hidden;
    slot.append(el);
    addReplies(c, hidden);
  }
  drawInboxAttention();
  observeInboxSize();
  measureNewsBodies();
  restoreForms(nextFocus ?? focus, nextFocus ? undefined : { preventScroll: true });
  if (seenFocused) {
    if (seenButton) seenButton.focus({ preventScroll: true });
    else focusInboxList();
  }
  if (olderFocused && !nextFocus) {
    if (olderButton && !olderButton.disabled) olderButton.focus({ preventScroll: true });
    else focusInboxList();
  }
}

function hasOtherProjectFindings() {
  const project = inboxAnswer?.cwd;
  return typeof project === "string" && project === listAnswer?.cwd && num(inboxAnswer.elsewhere) > 0
    && Array.isArray(listAnswer.projects)
    && listAnswer.projects.some((p) => typeof p?.cwd === "string" && p.cwd !== project && p.hasInboxFindings === true);
}

function inboxAttention(otherProjects = hasOtherProjectFindings()) {
  if ($("needsSlot").children.length || !$("pausedNote").hidden || !$("failingNote").hidden) return "needs attention";
  if (seenLines) return "something new";
  return otherProjects ? "new in other projects" : "";
}

function drawInboxAttention() {
  const slot = $("cardsSlot");
  const first = slot.children[0];
  const notice = first?.dataset?.otherProjects === "true" ? first : undefined;
  const otherProjects = hasOtherProjectFindings();
  if (otherProjects && !notice) {
    const note = textEl("div", "lnote", "New in other projects");
    note.dataset.otherProjects = "true";
    slot.insertBefore(note, first ?? null);
  } else if (!otherProjects && notice) {
    notice.remove();
  }
  const attention = inboxAttention(otherProjects);
  const label = attention ? "Inbox, " + attention : "Inbox";
  for (const [id, dot] of [["railList", "railDot"], ["tabInbox", "tabDot"]]) {
    $(dot).hidden = !attention;
    $(id).setAttribute("aria-label", label);
  }
  $("railList").title = label;
}

async function showRun(id) {
  if (!TOKEN) await tokenReady;
  let b;
  try {
    b = await fetch("/inbox/run?id=" + encodeURIComponent(id), { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    b = { error: String(e && e.message ? e.message : e) };
  }
  $("detailTitle").textContent = "The run that filed it";
  const box = $("detailBody");
  box.innerHTML = "";
  const lines = b && Array.isArray(b.lines) ? b.lines : [];
  if (!lines.length) box.append(textEl("div", "detail-row", (b && b.error) || "This run left no lines."));
  for (const l of lines) box.append(textEl("div", "detail-row", (l && l.kind ? l.kind + ": " : "") + str(l && l.text)));
  $("detail").showModal();
}

async function inboxAct(c, parts, act, reason) {
  const responseCwd = inboxAnswer?.cwd;
  const id = c.id;
  const active = document.activeElement;
  const had = parts.buttons.includes(active) ? { id, act: active.dataset.act, reason: active.dataset.reason } : undefined;
  sending.add(id);
  for (const b of parts.buttons) b.disabled = true;
  let r;
  try {
    r = act === "claim" ? await inboxPost("/inbox/claim", { id, from: SESSION }) : act === "withdraw" ? await inboxPost("/inbox/cancel", { id }) : await inboxPost("/inbox/dismiss", reason ? { id, reason } : { id });
  } finally {
    sending.delete(id);
  }
  const late = act === "withdraw" && r.status === 409 && r.body && typeof r.body.error === "string" ? plain(r.body.error[0].toUpperCase() + r.body.error.slice(1)) + "." : undefined;
  const settled = r.status === 200 ? plain(str(r.body.line)) : late !== undefined ? late : r.status === 409 && (r.body.status === "claimed" || r.body.status === "dismissed") ? (r.body.status === "claimed" ? "Already claimed." : "Already dismissed.") : undefined;
  if (settled !== undefined) {
    const withdrawn = act === "withdraw" && r.status === 200;
    inboxDone.set(id, { line: settled, at: Date.now(), card: c, cwd: responseCwd, claim: act === "claim" && r.status === 200, open: withdrawn, withdrawn });
    openForms.delete(id);
    drawInbox();
    if (had) restoreForms({ id, act: "line" });
    refreshList().catch(() => {});
    refresh().catch(() => {});
    return;
  }
  const notSent = "Not sent: " + plain(str(r.body && r.body.error)) + ". Try again.";
  if (act !== "withdraw") {
    inboxDone.set(id, { line: notSent, at: Date.now(), card: c, cwd: responseCwd, claim: false, open: true });
    drawInbox();
    restoreForms(had);
    return;
  }
  for (const b of parts.buttons) b.disabled = false;
  parts.stat.textContent = notSent;
}

/* clock: */
const MONTH_WORDS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_WORDS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dayNumber = (d) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
const hhmm = (d) => String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
function sinceWords(sinceMs, nowMs) {
  const a = new Date(sinceMs);
  const b = new Date(nowMs);
  const apart = dayNumber(b) - dayNumber(a);
  const time = hhmm(a);
  if (apart <= 0) return time;
  if (apart === 1) return "yesterday " + time;
  if (apart < 7) return DAY_WORDS[a.getDay()] + " " + time;
  const date = MONTH_WORDS[a.getMonth()] + " " + a.getDate();
  return a.getFullYear() === b.getFullYear() ? date + " " + time : date + " " + a.getFullYear() + " " + time;
}
function clock(iso) {
  const at = typeof iso === "number" ? iso : Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const now = Date.now();
  if (at <= now) return sinceWords(at, now);
  const a = new Date(at);
  const b = new Date(now);
  const ahead = dayNumber(a) - dayNumber(b);
  const time = hhmm(a);
  if (ahead <= 0) return time;
  if (ahead === 1) return "tomorrow " + time;
  if (ahead < 7) return DAY_WORDS[a.getDay()] + " " + time;
  return MONTH_WORDS[a.getMonth()] + " " + a.getDate() + (a.getFullYear() === b.getFullYear() ? "" : " " + a.getFullYear()) + " " + time;
}
/* :clock */
const FIRST_WINDOW_MS = 24 * 60 * 60 * 1000;
function newWindow(a) {
  const s = a && a.away;
  if (!s || typeof s !== "object" || typeof s.asOf !== "string" || typeof s.cwd !== "string") return undefined;
  const to = Date.parse(s.asOf);
  if (!Number.isFinite(to)) return undefined;
  const since = typeof s.since === "string" ? Date.parse(s.since) : NaN;
  let from = Number.isFinite(since) ? since : to - FIRST_WINDOW_MS;
  const seen = seenState.get(s.cwd);
  if (seen?.at) from = Math.max(from, Date.parse(seen.at));
  return { cwd: s.cwd, asOf: s.asOf, from, to, findings: num(s.findings) };
}
const isNew = (c, w) => {
  const at = Date.parse(c.createdAt);
  return at > w.from && at <= w.to;
};
function seenLineEl(withMark, project) {
  const el = document.createElement("div");
  el.className = "seenline";
  el.append(textEl("h4", "seenlabel", "New since you last looked"));
  const rule = textEl("span", "seenrule", "");
  rule.setAttribute("aria-hidden", "true");
  el.append(rule);
  if (!withMark) return [el, undefined];
  const seen = seenState.get(project) || {};
  const mark = inboxButton(seen.pending ? "Marking…" : "Mark project seen", "seen");
  if (seen.pending) mark.setAttribute("aria-disabled", "true");
  mark.onclick = () => void markSeen(project).catch(() => {});
  const stat = textEl("div", "seenstat", seen.error || "");
  stat.setAttribute("role", "status");
  el.append(mark, stat);
  return [el, mark];
}
function drawProjectActions(a) {
  const menu = $("projectActions");
  const body = $("projectActionsBody");
  const hadFocus = document.activeElement?.dataset?.act === "clear";
  body.innerHTML = "";
  const project = typeof a?.cwd === "string" ? a.cwd : "";
  const state = clearState.get(project) || {};
  const canClear = !!project && (num(a.more) > 0 || a.cards.some((card) => card && !card.question));
  menu.hidden = !project || !(canClear || state.pending || state.error || state.receipt);
  if (menu.hidden) { menu.open = false; return; }
  body.append(textEl("p", "", "Tool approvals stay open."));
  if (canClear || state.pending) {
    const button = inboxButton(state.pending ? "Clearing…" : "Dismiss open findings in this project", "clear");
    if (state.pending) button.setAttribute("aria-disabled", "true");
    button.onclick = () => void clearInbox(project).catch(() => {});
    body.append(button);
  }
  const status = textEl("div", "", state.error || state.receipt || "");
  status.setAttribute("role", "status");
  body.append(status);
  if (hadFocus) (body.querySelector('[data-act="clear"]') || menu.querySelector("summary"))?.focus({ preventScroll: true });
}
const seenState = new Map();
let seenLines = 0;
async function markSeen(project) {
  const w = newWindow(inboxAnswer);
  if (!w || w.cwd !== project) return;
  const previous = seenState.get(w.cwd) || {};
  if (previous.pending) return;
  seenState.set(w.cwd, { ...previous, pending: true, error: "" });
  drawInbox();
  const r = await inboxPost("/inbox/seen", { cwd: w.cwd, at: w.asOf });
  seenState.set(w.cwd, r.status === 200
    ? { ...previous, at: w.asOf, keepNewsFrom: previous.keepNewsFrom ?? w.from, pending: false, error: "" }
    : { ...previous, pending: false, error: "Not marked: " + plain(str(r.body && r.body.error)) + ". Try again." });
  if (inboxAnswer?.away?.cwd === w.cwd) {
    drawInbox();
    if (r.status === 200) refreshInbox().catch(() => {});
  }
}
const clearState = new Map();
async function clearInbox(project) {
  const previous = clearState.get(project) || {};
  if (previous.pending) return;
  clearState.set(project, { ...previous, pending: true, error: "" });
  drawInbox();
  const r = await inboxPost("/inbox/clear", { cwd: project });
  clearState.set(project, r.status === 200
    ? { ...previous, pending: false, error: "", receipt: str(r.body && r.body.line), at: Date.now() }
    : { ...previous, pending: false, error: "Not cleared: " + plain(str(r.body && r.body.error)) + ". Try again." });
  drawInbox();
  if (r.status === 200) refreshInbox().catch(() => {});
}

const starterBusy = new Set();
const starterLine = new Map();
let startersDrawn;
const STARTER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
function offeredStarters() {
  const list = inboxAnswer && Array.isArray(inboxAnswer.starters) ? inboxAnswer.starters : [];
  return list.filter((s) => s && typeof s === "object" && typeof s.name === "string" && STARTER_NAME.test(s.name));
}
function terminalHolds() {
  const h = (state && state.holder) || {};
  return h.kind === "terminal" && h.mine !== true && h.delivers === true && h.piLoops !== false;
}

function saidRow(el) {
  const [base, kind = ""] = String(el.className).trim().split(/\s+/);
  return base === "row" && ["", "user", "tool", "work", "think", "proposal"].includes(kind);
}
function conversationEmpty() {
  return !state.messageCount && ![...feed.children].some(saidRow);
}
function placeStarters() {
  const first = $("firstRun"), slot = $("startersSlot");
  first.hidden = !(offeredStarters().length && conversationEmpty());
  if (!first.hidden && slot.parentElement !== first) first.insertBefore(slot, $("firstRunWatch"));
  else if (first.hidden && slot.parentElement === first) $("lscroll").append(slot);
}

function drawStarters() {
  placeStarters();
  const slot = $("startersSlot");
  const list = offeredStarters();
  const held = terminalHolds();
  const home = !$("firstRun").hidden;
  const print = list.length ? JSON.stringify([list, held, [...starterBusy], [...starterLine], down, home]) : "";
  if (print === startersDrawn) return;
  startersDrawn = print;
  slot.innerHTML = "";
  if (!list.length) return;
  if (!home) slot.append(textEl("h3", "grp", "Start with a loop"));
  for (const s of list) {
    const card = document.createElement("section");
    card.className = "icard starter";
    card.dataset.starter = s.name;
    const head = document.createElement("div");
    head.className = "ih";
    head.append(textEl("b", "", s.name));
    if (num(s.budgetHintUsd) > 0) head.append(textEl("span", "chip", "≈ $" + num(s.budgetHintUsd) + "/day"));
    card.append(head);
    card.append(textEl("p", "ib", str(s.line)));
    const acts = document.createElement("div");
    acts.className = "acts";
    if (held) {
      const command = "/recipe add " + s.name + " --level report";
      acts.append(textEl("span", "im", "Add it from your terminal: " + command));
      const copy = inboxButton("Copy", "copy");
      copy.onclick = () => {
        const done = (line) => {
          starterLine.set(s.name, line);
          drawStarters();
        };
        const clip = navigator && navigator.clipboard;
        if (!clip || typeof clip.writeText !== "function") return done("Copy it by hand: " + command);
        clip.writeText(command).then(() => done("Copied."), () => done("Copy it by hand: " + command));
      };
      acts.append(copy);
    } else {
      const busy = starterBusy.has(s.name);
      const add = inboxButton(busy ? "Adding…" : "Add", "add");
      add.disabled = busy || down;
      add.onclick = () => void addStarter(s.name).catch(() => {});
      acts.append(add);
    }
    card.append(acts);
    const stat = textEl("div", "cstat", starterLine.get(s.name) || "");
    stat.setAttribute("role", "status");
    card.append(stat);
    slot.append(card);
  }
}

async function addStarter(name) {
  if (starterBusy.has(name) || terminalHolds() || !offeredStarters().some((s) => s.name === name)) return;
  starterBusy.add(name);
  starterLine.delete(name);
  drawStarters();
  const r = await api("/prompt", { text: "/recipe add " + name + " --level report" });
  starterBusy.delete(name);
  if (!r.success) starterLine.set(name, "Not added: " + plain(str(r.error)));
  drawStarters();
  refreshList().catch(() => {});
}

function moveFocus(i, how) {
  if (!convRows.length) return;
  focusAt = Math.max(0, Math.min(convRows.length - 1, i));
  convRows.forEach((el, j) => (el.tabIndex = j === focusAt ? 0 : -1));
  convRows[focusAt].focus(how);
}
$("convs").addEventListener("keydown", (e) => {
  const at = convRows.indexOf(e.target);
  const from = at >= 0 ? at : focusAt;
  if (e.key === "ArrowDown") moveFocus(from + 1);
  else if (e.key === "ArrowUp") moveFocus(from - 1);
  else if (e.key === "Home") moveFocus(0);
  else if (e.key === "End") moveFocus(convRows.length - 1);
  else if (e.key === "Enter" && at >= 0) location.assign(convRows[at].href);
  else return;
  e.preventDefault();
});
function setListProject(cwd) {
  if (cwd === (listSelection.cwd ?? listedProject())) return;
  listSelection = { cwd };
  $("lscroll").scrollTop = 0;
  $("convs").innerHTML = "";
  convRows.length = 0;
  inboxAnswer = undefined;
  drawInbox();
  drawStarters();
}
$("project").onchange = () => {
  const selected = $("project").value;
  if (selected) setListProject(selected);
  refreshList().catch(() => {});
};
const listedProject = () => (listAnswer && typeof listAnswer.cwd === "string" && listAnswer.cwd ? listAnswer.cwd : undefined);
function projectName(project) {
  return plain(str(project)).split(/[\\/]/).filter(Boolean).pop() || plain(str(project));
}
function projectParent(project) {
  return plain(str(project)).replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
}
async function startConversationIn(project) {
  const r = await inboxPost("/conversations/new", { cwd: project });
  const m = r.status === 200 && typeof r.body.url === "string" ? /^\/c\/([^/?#]+)\/$/.exec(r.body.url) : null;
  if (!m) return { error: plain(str(r.body && r.body.error) || "the server did not answer") };
  return { url: r.body.url, id: decodeURIComponent(m[1]) };
}
$("newConv").onclick = () => {
  const project = listSelection.cwd || listedProject() || cwd || undefined;
  const note = row("notice", "", "starting a new conversation in " + projectName(project) + "…");
  startConversationIn(project)
    .then((r) => (r.url ? location.assign(r.url + "#chat") : void (note.textContent = "No new conversation in " + projectName(project) + ": " + r.error)))
    .catch(() => {});
};
function focusInboxList() {
  const list = $("lscroll");
  list.tabIndex = -1;
  list.focus({ preventScroll: true });
}

$("railChat").onclick = () => {
  if (document.body.dataset.pane !== "chat") {
    if (history.pushState) history.pushState(null, "", "#chat");
    showPane("chat");
  }
  $("input").focus();
};

$("railList").onclick = () => {
  if (document.body.dataset.pane !== "inbox") {
    if (history.pushState) history.pushState(null, "", "#inbox");
    showPane("inbox");
  }
  if ($("needsSlot").children.length || $("cardsSlot").children.length) focusInboxList();
  else moveFocus(focusAt, { preventScroll: true });
  $("lscroll").scrollTop = 0;
};

let openTitle = "";
let shownOpen = false;
function showOpenConversation() {
  if (shownOpen) return;
  const row = convRows.find((el) => el.dataset.conv === SESSION);
  if (!row) return;
  shownOpen = true;
  if (inboxAttention() || $("lscroll").scrollTop > 0 || convRows.includes(document.activeElement)) return;
  row.scrollIntoView?.({ block: "nearest" });
}
let firstSaid = "";
function saidFirst(text) {
  if (firstSaid || !text) return;
  firstSaid = plain(str(text)).replace(/\s+/g, " ").trim();
  drawTitle();
}
function drawTitle() {
  const title = plain(str(state.sessionName || openTitle || firstSaid)).trim();
  $("title").textContent = title || (state.messageCount ? SESSION.slice(0, 13) : "New conversation");
  $("title").title = title ? title + "\n" + SESSION : SESSION;
}

function drawFrame(s) {
  const h = s.holder || {};
  const terminal = h.kind === "terminal" && h.mine !== true && h.delivers === true;
  const held = terminal && h.piLoops !== false;
  const beside = terminal && h.piLoops === false;
  const line = $("held");
  const a0 = s.automation || {};
  const hold = !down && typeof a0.upgradeHold === "string" ? a0.upgradeHold : "";
  line.hidden = !held && !beside && !down && !hold;
  line.innerHTML = "";
  if (down) line.append(spanOf("", DOWN_LINE));
  else if (hold) {
    line.append(spanOf("", "⏸"), spanOf("", plain(hold)));
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "sm";
    resume.textContent = "Resume pi-loops";
    resume.onclick = () => resumeFromPage(resume);
    line.append(resume);
  }
  else if (held) line.append(spanOf("", "⌨"), spanOf("", HELD_LINE));
  if (held && h.turnSince && Number.isFinite(Date.parse(h.turnSince))) line.append(spanOf("", "· answering since " + clock(h.turnSince)));
  else if (beside) line.append(spanOf("", "⌨"), spanOf("", BESIDE_LINE));
  $("input").placeholder = held ? "Message (answered in your terminal)…" : PLACEHOLDER;
  const a = s.automation || {};
  const up = !down && !!a.installed && a.hostPid !== undefined && a.hostPid !== null;
  const host = $("sbHost");
  host.innerHTML = "";
  host.append(spanOf("st " + (up ? "up" : "down")), spanOf("", up ? "pi-loops running in the background" : down ? "reconnecting…" : a.paused ? "loops and checks are paused: " + plain(str(a.paused)) : "pi-loops is not running"));
  const note = $("pausedNote");
  const why = down ? DOWN_LINE + " Actions are off until it answers." : hold ? plain(hold) : a.paused ? "Loops and checks are paused: " + plain(str(a.paused)) + (str(a.paused) === "pi-loops is not running" ? ". Start it with pi-loops start in a terminal." : "") : "";
  note.hidden = !why;
  note.innerHTML = "";
  if (why) note.append(spanOf("", why));
  if (hold && !down) {
    const resume = document.createElement("button");
    resume.type = "button";
    resume.className = "sm";
    resume.textContent = "Resume pi-loops";
    resume.onclick = () => resumeFromPage(resume);
    note.append(resume);
  }
  if (inboxAnswer) drawInboxAttention();
  drawTitle();
  drawStarters();
}

let failingHere = [];
function drawFailingNote(jobs) {
  const was = failingHere.length > 0;
  failingHere = jobs.filter((j) => j.enabled && num(j.failing) > 0).sort((x, y) => num(y.failing) - num(x.failing));
  const note = $("failingNote");
  note.innerHTML = "";
  note.hidden = !failingHere.length;
  for (const j of failingHere) {
    const line = document.createElement("p");
    line.className = "failing-line";
    const name = plain(str(j.label || j.name || j.id));
    const err = plain(str(j.lastError || ""));
    line.append(spanOf("", name + " has failed " + num(j.failing) + " times in a row" + (err ? ": " + err : ".")));
    const open = document.createElement("button");
    open.type = "button";
    open.className = "sm";
    open.textContent = "Open the loop";
    open.onclick = () => openLoopCard(str(j.id));
    line.append(open);
    note.append(line);
  }
  if (inboxAnswer) drawInboxAttention();
  if (activityAnswer && was !== failingHere.length > 0) drawTabTitle(activityAnswer.attention);
}
function openLoopCard(id) {
  const key = "job:" + id;
  openCards.add(key);
  if (phone() && document.body.dataset.pane !== "loops") {
    if (history.pushState) history.pushState(null, "", "#loops");
    showPane("loops");
  } else if (!phone()) {
    showLoopsRail();
  }
  const card = [...$("auto").querySelectorAll("details[data-key]")].find((d) => d.dataset.key === key);
  if (!card) return;
  card.open = true;
  if (card.scrollIntoView) card.scrollIntoView({ block: "nearest" });
  card.querySelector("summary")?.focus?.({ preventScroll: true });
}

async function resumeFromPage(button) {
  if (!TOKEN) await tokenReady;
  button.disabled = true;
  let body;
  try {
    const r = await fetch("/resume", { method: "POST", headers: { "x-pi-web-token": TOKEN, "content-type": "application/json" }, body: "{}" });
    body = await r.json();
  } catch (e) {
    body = { error: "pi-loops cannot be reached" };
  }
  if (body && body.error) {
    button.disabled = false;
    button.after(spanOf("", plain(str(body.error))));
    return;
  }
  refresh();
}

let activityAnswer;
const STRIP_KEY = "pi-loops-strip";
let stripOpen = remembered(STRIP_KEY, "closed") === "open";

async function refreshActivity() {
  if (!TOKEN) await tokenReady;
  let body;
  try {
    body = await fetch("/activity?session=" + encodeURIComponent(SESSION), { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    return;
  }
  if (!body || !Array.isArray(body.items)) return;
  activityAnswer = body;
  drawStrip();
  drawTabTitle(body.attention);
  notifyFrom(body.attention);
}

const sameDay = (iso) => {
  const at = new Date(Date.parse(iso));
  const now = new Date();
  return at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
};


function stripSummary(items) {
  const today = items.filter((i) => sameDay(i.finishedAt));
  const latest = new Map();
  for (const i of today) {
    if (i.stopped) continue;
    const name = (i.kind === "rule" ? "rule " : "") + sourceName(i);
    if (!latest.has(name) || Date.parse(i.finishedAt) > Date.parse(latest.get(name).finishedAt)) latest.set(name, i);
  }
  const failures = [...latest].filter(([, i]) => i.ok === false).sort((a, b) => Date.parse(b[1].finishedAt) - Date.parse(a[1].finishedAt)).map(([name]) => name);
  const recovered = today.some((i) => !i.stopped && i.ok === false && !failures.includes((i.kind === "rule" ? "rule " : "") + sourceName(i)));
  return { failures, recovered, costUsd: today.reduce((sum, i) => sum + num(i.costUsd), 0) };
}

function sourceName(i) {
  const src = i.source || {};
  return plain(str(src.label || src.name || src.id)) + (src.gone ? " (removed)" : "");
}

function failedNames(failures) {
  return failures.slice(0, 3).join(", ") + (failures.length > 3 ? " +" + (failures.length - 3) + " more" : "");
}

function todayWords(a) {
  const sum = stripSummary(a.items);
  if (!a.items.some((i) => sameDay(i.finishedAt))) return ["Nothing ran today yet."];
  const cut = num(a.more) > 0 && sameDay(a.items[a.items.length - 1].finishedAt);
  return ["$" + sum.costUsd.toFixed(2) + (cut ? "+" : "")];
}

function activityLine(i) {
  const name = sourceName(i);
  const bits = [];
  if (i.kind === "rule") {
    bits.push(i.ok === false ? "check failed: " + plain(str(i.error)) : "matched" + (num(i.findings) ? " · in inbox" : "") + (i.inChat ? " · in chat" : ""));
    if (i.ok !== false && i.text) bits.push(plain(str(i.text)));
    return { mark: i.ok === false ? "✗" : "◆", text: "rule " + name + " · " + bits.join(" · ") };
  }
  const why = str(i.error);
  if (i.stopped) bits.push(i.stoppedBy === "person" ? "stopped by you" : why && why !== "aborted" ? plain(/^stopped\b/.test(why) ? why : "stopped: " + why) : "stopped");
  else if (i.ok === false) bits.push(plain(str(i.error || "failed")));
  else bits.push(plural(num(i.findings), "finding"));
  if (i.warning) bits.push("! " + plain(str(i.warning)));
  if (num(i.seconds)) bits.push(num(i.seconds) + "s");
  if (num(i.costUsd)) bits.push("$" + num(i.costUsd).toFixed(3));
  if (i.inChat === true) bits.push("in chat");
  return { mark: i.stopped ? "■" : i.ok === false ? "✗" : "✓", text: name + " · " + bits.join(" · ") };
}

function drawStrip() {
  drawStripInto($("activitySlot"));
}

let inboxNavigationRevision = 0;
async function openInboxFinding(id, project, { followConversationProject = false } = {}) {
  const revision = ++inboxNavigationRevision;
  const currentProject = listSelection.cwd ?? listedProject();
  const differentProject = typeof project === "string" && project !== currentProject;
  const returnToProject = followConversationProject && differentProject;
  if (returnToProject) {
    setListProject(undefined);
    if (listAnswer?.projects?.some((p) => p.cwd === project)) $("project").value = project;
  }
  showPane("inbox");
  let selection = listSelection;
  const navigationIsCurrent = () => revision === inboxNavigationRevision && selection === listSelection && document.body.dataset.pane === "inbox";
  const listed = () => [inboxAnswer?.cards, inboxAnswer?.handled].some((cards) => Array.isArray(cards) && cards.some((c) => c?.id === id));
  if (!followConversationProject && differentProject && project) {
    const projectsReady = await refreshList();
    if (!navigationIsCurrent()) return;
    if (!projectsReady || !listAnswer?.projects?.some((p) => p.cwd === project)) return focusInboxList();

    const previous = selection.cwd;
    setListProject(project);
    selection = listSelection;
    const projectReady = await refreshList();
    if (!navigationIsCurrent()) return;
    if (!projectReady && inboxAnswer?.cwd !== project) {
      setListProject(previous);
      selection = listSelection;
      await refreshList();
      if (navigationIsCurrent()) focusInboxList();
      return;
    }
  } else if (returnToProject || !inboxAnswer) await refreshList();
  else if (!cardParts.has(id) && !listed()) await refreshInbox();
  if (!navigationIsCurrent()) return;

  let card = cardParts.get(id)?.card;
  if (!card && listed()) {
    newsOpen = true;
    drawInbox();
    card = cardParts.get(id)?.card;
  } else if (card?.hidden) {
    handledOpen = true;
    drawInbox();
    card = cardParts.get(id)?.card;
  }
  if (!card || card.hidden) return focusInboxList();
  card.tabIndex = -1;
  card.focus({ preventScroll: true });
  card.scrollIntoView?.({ block: "nearest" });
}

function drawStripInto(slot) {
  const oldHead = slot.children[0];
  const oldList = slot.children[1];
  const active = document.activeElement;
  const oldScrollTop = oldList?.scrollTop ?? 0;
  const focusedActivityId = oldList && active?.parentElement === oldList ? active.dataset.activityId : undefined;
  slot.innerHTML = "";
  const a = activityAnswer;
  if (!a || (!hasLoopsHere && !a.items.length)) return;
  const sum = stripSummary(a.items);
  const words = todayWords(a);
  const head = document.createElement("button");
  head.type = "button";
  head.className = "strip-head";
  head.setAttribute("aria-expanded", stripOpen ? "true" : "false");
  const today = words[0] === "Nothing ran today yet." ? words[0] : "Today: " + words[0];
  const summary = textEl("span", "strip-summary", today);
  const paused = !!a.attention?.budget;
  if (today !== "Nothing ran today yet.") {
    if (sum.failures.length) summary.append(textEl("span", "bad", " · " + failedNames(sum.failures) + " failed"));
    else if (!paused) summary.append(textEl("span", "", " · all ok" + (sum.recovered ? " now" : "")));
  }
  if (paused) summary.append(textEl("span", "bad", " · dispatching is paused until tomorrow"));
  head.append(summary);
  if (!a.items.length) {
    head.disabled = true;
    head.removeAttribute("aria-expanded");
    slot.append(head);
    return;
  }
  const chevron = textEl("span", "chev", " " + (stripOpen ? "▾" : "▸"));
  chevron.setAttribute("aria-hidden", "true");
  head.append(chevron);
  head.addEventListener("click", () => {
    stripOpen = !stripOpen;
    remember(STRIP_KEY, stripOpen ? "open" : "closed");
    drawStrip();
  });
  slot.append(head);
  let focusTarget = active && (active === oldHead || focusedActivityId !== undefined) ? head : undefined;
  if (!stripOpen) {
    focusTarget?.focus({ preventScroll: true });
    return;
  }
  const list = document.createElement("ul");
  list.setAttribute("role", "list");
  for (const i of a.items) {
    const li = document.createElement("li");
    li.className = "act" + (i.ok === false && !i.stopped ? " bad" : "");
    const line = activityLine(i);
    li.append(textEl("span", "when", clock(i.finishedAt)), textEl("span", "mark", line.mark), textEl("span", "t", line.text));
    li.title = line.text;
    const ids = Array.isArray(i.inboxIds) ? i.inboxIds : [];
    if (ids.length) {
      li.dataset.inb = str(ids[0]);
      li.dataset.activityId = str(i.id);
      if (li.dataset.activityId === focusedActivityId) focusTarget = li;
      li.tabIndex = 0;
      li.setAttribute("role", "link");
      const go = () => openInboxFinding(li.dataset.inb, a.cwd, { followConversationProject: true }).catch(() => {});
      li.addEventListener("click", go);
      li.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
    }
    list.append(li);
  }
  if (num(a.more)) list.append(textEl("li", "act dim", "… " + num(a.more) + " more in the last day"));
  slot.append(list);
  list.scrollTop = oldScrollTop;
  focusTarget?.focus({ preventScroll: true });
}

function tabTitle(att, failing = 0) {
  return num(att && att.decisions) || num(att && att.news) || failing ? "• pi-loops" : "pi-loops";
}
function drawTabTitle(att) {
  const title = tabTitle(att, failingHere.length);
  document.title = title;
  try {
    const set = title !== "pi-loops" ? navigator.setAppBadge && navigator.setAppBadge() : navigator.clearAppBadge && navigator.clearAppBadge();
    if (set && set.catch) set.catch(() => {});
  } catch (_) {
    // A browser without the badge, or one that refuses it here: the title says the same.
  }
}

const NOTIFY_KEY = "pi-loops-notify";
const NOTIFIED_KEY = "pi-loops-notified";
const NOTIFIED_MAX = 200;
let notifyOn = remembered(NOTIFY_KEY, "off") === "on";
let notifyLooked = false;

function notifyKeys(att) {
  if (!att) return [];
  return (Array.isArray(att.newDecisions) ? att.newDecisions : []).map((d) => ({ key: "d:" + str(d.id), text: plain(str(d.headline)), id: d.id, cwd: d.cwd }));
}

function notifyFrom(att) {
  let known = [];
  try {
    known = JSON.parse(remembered(NOTIFIED_KEY, "[]"));
  } catch (_) {
    known = [];
  }
  if (!Array.isArray(known)) known = [];
  const fresh = notifyKeys(att).filter((k) => !known.includes(k.key));
  const first = !notifyLooked;
  notifyLooked = true;
  if (!fresh.length) return;
  remember(NOTIFIED_KEY, JSON.stringify([...known, ...fresh.map((k) => k.key)].slice(-NOTIFIED_MAX)));
  if (first || !notifyOn || document.visibilityState !== "hidden" || typeof Notification !== "function" || Notification.permission !== "granted") return;
  const body = fresh.length === 1 ? fresh[0].text : fresh.length + " decisions need you";
  try {
    const shown = new Notification(fresh.length === 1 ? "A decision needs you" : "pi-loops", { body, tag: fresh[0].key });
    shown.onclick = () => {
      if (window.focus) window.focus();
      const decision = fresh.length === 1 && fresh[0].id ? fresh[0] : undefined;
      if (decision) openInboxFinding(decision.id, decision.cwd).catch(() => {});
      else {
        inboxNavigationRevision++;
        showPane("inbox");
      }
      shown.close();
    };
  } catch (_) {
    // A browser that lists the API and refuses it here: nothing to show.
  }
}

function drawNotifyToggle() {
  const b = $("notifyMe");
  if (!window.isSecureContext || typeof Notification !== "function") {
    b.textContent = "Notifications need https or localhost";
    b.disabled = true;
    return;
  }
  if (Notification.permission === "denied") {
    b.textContent = "Notifications are blocked for this site";
    b.disabled = true;
    return;
  }
  b.disabled = false;
  b.textContent = "Notifications: " + (notifyOn && Notification.permission === "granted" ? "on" : "off");
}
$("notifyMe").addEventListener("click", async () => {
  if (!window.isSecureContext || typeof Notification !== "function") return;
  if (notifyOn) notifyOn = false;
  else {
    const p = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    notifyOn = p === "granted";
  }
  remember(NOTIFY_KEY, notifyOn ? "on" : "off");
  drawNotifyToggle();
});
drawNotifyToggle();

const PANES = { inbox: $("tabInbox"), chat: $("tabChat"), loops: $("tabLoops") };
let savedInboxPosition;
function showPane(pane) {
  const p = PANES[pane] ? pane : "chat";
  const previous = document.body.dataset.pane;
  const switchingOnPhone = previous !== p && phone();
  if (switchingOnPhone && previous === "inbox") {
    const list = $("lscroll");
    savedInboxPosition = { selection: listSelection, scrollTop: list.scrollTop, cards: visibleInboxCards(list) };
  }
  document.body.dataset.pane = p;
  if (p !== "inbox" && loopFilter) { loopFilter = undefined; drawInbox(); }
  for (const [k, el] of Object.entries(PANES)) el.className = k === p ? "on" : "";
  $("railList").classList.toggle("on", p === "inbox");
  $("railChat").classList.toggle("on", p === "chat");
  applyPanelHere();
  if (switchingOnPhone && previous && p === "inbox") {
    const position = savedInboxPosition;
    savedInboxPosition = undefined;
    const list = $("lscroll");
    if (position?.selection === listSelection) {
      list.scrollTop = position.scrollTop;
      restoreVisibleInboxCards(list, position.cards);
    } else {
      list.scrollTop = 0;
    }
  }
  if (p === "chat") {
    autoGrow();
    if (atBottom) feed.scrollTop = feed.scrollHeight;
  }
}
for (const [k, el] of Object.entries(PANES)) {
  el.onclick = (e) => {
    e.preventDefault();
    const samePane = document.body.dataset.pane === k;
    if (history.pushState && !samePane) history.pushState(null, "", "#" + k);
    showPane(k);
    if (samePane && k === "inbox") $("lscroll").scrollTop = 0;
  };
}
showPane((location.hash || "").slice(1));
if (window.addEventListener) window.addEventListener("popstate", () => { showPane((location.hash || "").slice(1)); });

const WATCH_EXAMPLES = [
  "Every morning at 9, read TODO.md and tell me about new unchecked items",
  "When ~/build.done appears, run cargo test and show me the result",
  "每 30 分钟看一下 CI，红了告诉我",
];
const WATCH_ANSWER_MS = 90000;
const WATCH_TIME = /\d\s*(?:am|pm|m|min|minutes?|h|hours?|s|secs?|seconds?|d|days?|分钟|小时|秒|天|点)\b|\b(?:every|each|daily|nightly|hourly|weekly|biweekly|fortnightly|monthly|quarterly|yearly|annually|(?:morning|afternoon|evening|night)s?|noon|midnight|tomorrow|tonight|today|at\s+(?:\d|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon|midnight)|@(?:hourly|daily|weekly|monthly)|in\s+(?:\d|an?\s+(?:hour|minute|day|week)|a\s+(?:few|couple\s+of)\s+(?:minutes|hours|days|weeks))|(?:next|this)\s+(?:week|month|quarter|year|weekend|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:once|twice)\s+a\s+(?:day|week|month)|(?:mon|tue|wed|thu|fri|sat|sun)s?|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?|weekdays?|weeknights?|weekends?)\b|每|天|点|小时|分钟|周|明天|今晚|晚上|早上|下午|中午|凌晨|季度|(?:^|\s)(?:[\d*\/,-]+\s+){4}[\d*\/,-]+(?:\s|$)/i;
const WATCH_WAIT = /\b(?:when|whenever|if|once|until|as soon as|after|appears?|exists?|changes?|fails?|gets?|arrives?|merge[sd]?|finish(?:es|ed)?|lands?)\b|当|如果|一旦|等|出现|存在|变|红|失败|完成|合并/i;
function readsLikeNow(sentence) {
  const s = String(sentence || "");
  return !WATCH_TIME.test(s) && !WATCH_WAIT.test(s);
}
let proposalsHere = [];
let proposalsElsewhere = [];
const inboxProposals = new Map();
const PROPOSAL_RECEIPT_MS = 60000;
function inboxProposalRecs() {
  const listed = new Set(proposalsElsewhere.map(proposalKey));
  for (const [key, rec] of inboxProposals) {
    if (listed.has(key) || rec.posting) continue;
    if (!rec.line || Date.now() - (rec.settledAt || 0) > PROPOSAL_RECEIPT_MS) inboxProposals.delete(key);
  }
  for (const p of proposalsElsewhere) {
    const key = proposalKey(p);
    if (inboxProposals.has(key)) continue;
    const rec = { p, card: undefined, row: undefined, modal: false, line: "", posting: false, stat: undefined, buttons: [], acts: [] };
    rec.card = proposalCardEl(rec);
    rec.card.insertBefore(textEl("div", "im", "Proposed in another conversation"), rec.card.children[1] ?? null);
    inboxProposals.set(key, rec);
  }
  return [...inboxProposals.values()].sort((x, y) => Date.parse(str(y.p.at)) - Date.parse(str(x.p.at)));
}
function showProposal(key) {
  const here = proposalCards.get(key);
  const there = inboxProposals.get(key);
  const pane = here ? "chat" : there ? "inbox" : undefined;
  if (!pane) return;
  if (document.body.dataset.pane !== pane) {
    if (history.pushState) history.pushState(null, "", "#" + pane);
    showPane(pane);
  }
  const card = (here || there).card;
  if (here?.modal && !watchDialog().open) watchToFeed(here);
  if (card.scrollIntoView) card.scrollIntoView({ block: "center" });
}
const proposalCards = new Map();
let historyDrawn = false;
let watchReading;
let lastReply = "";
const proposalKey = (p) => str(p.kind) + ":" + str(p.id);

function watchDialog() { return $("watch"); }
function watchSay(text, bad) {
  const st = $("watchStatus");
  st.textContent = text || "";
  st.hidden = !text;
  st.className = "notice" + (bad ? " bad" : "");
}
function openWatch(prefill) {
  const dlg = watchDialog();
  const ex = $("watchEx");
  ex.innerHTML = "";
  for (const e of WATCH_EXAMPLES) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = e;
    b.onclick = () => { $("watchText").value = e; $("watchText").focus(); };
    ex.append(b);
  }
  watchPlanShown(false);
  if (prefill !== undefined) $("watchText").value = prefill;
  watchBoxClosed();
  $("watchCards").innerHTML = "";
  watchSay("");
  if (!dlg.open) dlg.showModal();
  $("watchText").focus();
}
function watchPlanShown(shown) {
  $("watchEx").hidden = shown;
  $("watchHow").hidden = shown;
  $("watchRead").className = shown ? "" : "primary";
}
function nowCard() {
  const card = document.createElement("div");
  card.className = "plan now";
  const head = document.createElement("div");
  head.className = "planh bad";
  head.textContent = "This reads like something to do now, not something to watch.";
  const hint = document.createElement("div");
  hint.className = "dim";
  hint.textContent = "Add a time (“every morning at 9”, “每 30 分钟”) or something to wait for (“when ~/build.done appears”), then what to do. To do it now, say it in the conversation instead.";
  card.append(head, hint);
  return card;
}
function needsMoreCard(reply) {
  const card = document.createElement("div");
  card.className = "plan more";
  const head = document.createElement("div");
  head.className = "planh";
  head.textContent = "pi needs more before it can set this up";
  const body = document.createElement("div");
  body.className = "ib";
  body.textContent = plain(capped(reply || "(pi said nothing)", 1200));
  const hint = document.createElement("div");
  hint.className = "dim";
  hint.textContent = "Edit the sentence above and read it again.";
  card.append(head, body, hint);
  return card;
}
async function readWatch() {
  const text = $("watchText").value.trim();
  if (!text) return;
  const cards = $("watchCards");
  watchBoxClosed();
  cards.innerHTML = "";
  watchPlanShown(false);
  watchSay("");
  if (readsLikeNow(text)) { cards.append(nowCard()); return; }
  if (watchReading) clearTimeout(watchReading.timer);
  const shown = "Watch for: " + text;
  if (!busy && !(state.requests || []).length) {
    row("user", "you", shown);
    drewLocally.push(shown);
    if (drewLocally.length > 20) drewLocally.shift();
  }
  lastReply = "";
  const known = new Set([...proposalCards.keys(), ...proposalsHere.map(proposalKey)]);
  watchReading = { since: Date.now(), text: shown, turn: false, gotPlan: false, known, timer: setTimeout(() => {
    if (!watchReading || watchReading.gotPlan) return;
    watchReading = undefined;
    watchSay("pi did not answer in time; the conversation has its reply when it comes.", true);
  }, WATCH_ANSWER_MS) };
  watchSay("pi is reading it…");
  const r = await api("/prompt", { text: shown, images: [] });
  if (!r.success) {
    clearTimeout(watchReading?.timer);
    watchReading = undefined;
    watchSay(r.error || "pi did not take it", true);
    return;
  }
  if (r.elsewhere) {
    clearTimeout(watchReading?.timer);
    watchReading = undefined;
    watchSay("Your terminal has this conversation and answers what you send: it asks you there before it sets anything up.");
    row("notice", "", "open in a terminal: answered there");
  } else if (r.aside) {
    clearTimeout(watchReading?.timer);
    watchReading = undefined;
    watchSay("This page shows an older copy of this conversation: your sentence is answered once it reads the new one.");
  } else if (r.queued) refresh();
}
function watchTurnEnded() {
  if (!watchReading || watchReading.gotPlan || !watchReading.turn) return;
  clearTimeout(watchReading.timer);
  watchReading = undefined;
  watchSay("");
  if (!watchDialog().open) return;
  const card = needsMoreCard(lastReply);
  $("watchCards").append(card);
  if (card.scrollIntoView) card.scrollIntoView({ block: "start" });
}
function watchResult(message) {
  const d = message.details || {};
  if (message.isError || d.proposed !== true) return;
  if (watchReading) {
    watchReading.gotPlan = true;
    clearTimeout(watchReading.timer);
  }
  refreshWatch().catch(() => {});
}
async function refreshWatch() {
  if (!TOKEN) await tokenReady;
  let body;
  const selection = listSelection;
  const q = "?session=" + encodeURIComponent(SESSION) + (selection.cwd !== undefined ? "&cwd=" + encodeURIComponent(selection.cwd) : "");
  try {
    body = await fetch("/watch" + q, { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    return;
  }
  if (!body || !Array.isArray(body.proposals)) return;
  const valid = body.proposals.filter((p) => p && typeof p === "object" && (p.kind === "schedule" || p.kind === "rule") && typeof p.id === "string");
  proposalsHere = valid.filter((p) => p.session === SESSION);
  if (selection.cwd === undefined || selection.cwd === listSelection.cwd) {
    const elsewhere = valid.filter((p) => p.session !== SESSION && p.here === true);
    const was = proposalsElsewhere.map(proposalKey).join(" ");
    proposalsElsewhere = elsewhere;
    if (inboxAnswer && was !== elsewhere.map(proposalKey).join(" ")) drawInbox();
  }
  const keys = new Set(valid.map(proposalKey));
  const changed = keys.size !== proposedKeys.size || [...keys].some((k) => !proposedKeys.has(k));
  proposedKeys = keys;
  drawProposals();
  if (changed && state && state.automation) renderSidebar(state);
}
function drawProposals() {
  if (!historyDrawn) return;
  const listed = new Set(proposalsHere.map(proposalKey));
  for (const [key, rec] of proposalCards) {
    if (listed.has(key) || rec.line || rec.posting) continue;
    if (rec.row) rec.row.remove();
    else rec.card.remove();
    proposalCards.delete(key);
  }
  for (const p of proposalsHere) {
    const key = proposalKey(p);
    if (proposalCards.has(key)) continue;
    const rec = { p, card: undefined, row: undefined, modal: false, line: "", posting: false, stat: undefined, buttons: [], acts: [] };
    rec.card = proposalCardEl(rec);
    proposalCards.set(key, rec);
    if (watchReading && !watchReading.known.has(key) && watchDialog().open) watchToBox(rec);
    else watchToFeed(rec);
  }
}
function proposalCardEl(rec) {
  const p = rec.p;
  const card = document.createElement("article");
  card.className = "icard decision proposal";
  card.dataset.proposal = proposalKey(p);
  const head = document.createElement("div");
  head.className = "ih";
  head.append(textEl("span", "flag", "⚑"), textEl("b", "", "Set up this watch?"));
  const when = textEl("span", "when", ago(p.at));
  when.title = clock(p.at);
  head.append(when);
  const dl = document.createElement("dl");
  for (const r of Array.isArray(p.rows) ? p.rows : []) {
    if (!Array.isArray(r)) continue;
    dl.append(textEl("dt", "", r[0]));
    dl.append(textEl("dd", r[0] === "Careful" ? "bad" : "", r[1]));
  }
  const options = (Array.isArray(p.options) ? p.options : []).map(str);
  const sets = options.filter((o) => o !== "Cancel");
  const acts = document.createElement("div");
  acts.className = "acts";
  const others = document.createElement("div");
  others.className = "acts others";
  others.hidden = true;
  const button = (label, value, primary) => {
    const b = inboxButton(label, "watch", primary);
    b.onclick = () => { watchAnswer(rec, value).catch(() => {}); };
    return b;
  };
  if (sets.length) acts.append(button(sets[0], sets[0], true));
  if (sets.length > 1) {
    const other = inboxButton("Other…", "other");
    other.onclick = () => { others.hidden = !others.hidden; };
    acts.append(other);
    for (const o of sets.slice(1)) others.append(button(o, o, false));
  }
  acts.append(button("Cancel", "Cancel", false));
  const stat = textEl("div", "cstat", "");
  stat.setAttribute("role", "status");
  card.append(head, dl, acts, others, stat);
  rec.stat = stat;
  rec.acts = [acts, others];
  rec.buttons = [...acts.children, ...others.children];
  return card;
}
async function watchAnswer(rec, value) {
  if (rec.posting || rec.line) return;
  rec.posting = true;
  for (const b of rec.buttons) b.disabled = true;
  rec.stat.textContent = value === "Cancel" ? "cancelling…" : "setting it up…";
  const r = await inboxPost("/watch/answer", { kind: rec.p.kind, id: rec.p.id, answer: value });
  rec.posting = false;
  const o = r.body || {};
  if (r.status !== 200 || typeof o.outcome !== "string") {
    for (const b of rec.buttons) b.disabled = down;
    rec.stat.textContent = "Not answered: " + plain(str(o.error) || "pi-loops did not answer");
    return;
  }
  const line = o.outcome === "set" ? "Set up · " + value.replace(/^Set it up · /, "") : o.outcome === "cancelled" ? "Cancelled. Nothing runs." : plain(str(o.line));
  watchSettle(rec, line, o.outcome === "set");
}
function watchSettle(rec, line, created) {
  rec.line = line;
  rec.settledAt = Date.now();
  for (const el of rec.acts) el.remove();
  rec.stat.textContent = line;
  rec.card.classList.add("done");
  if (created) {
    refresh().catch(() => {});
    refreshInbox().catch(() => {});
  }
  if (rec.modal && watchDialog().open) {
    $("watchClose").onclick();
    $("input").focus();
  }
}
function watchToBox(rec) {
  clearTimeout(watchReading.timer);
  watchReading = undefined;
  watchSay("");
  rec.modal = true;
  $("watchCards").append(rec.card);
  watchPlanShown(true);
  if (rec.card.scrollIntoView) rec.card.scrollIntoView({ block: "start" });
}
function watchToFeed(rec) {
  rec.modal = false;
  rec.row = row("proposal", "", "").parentElement;
  rec.row.append(rec.card);
  scroll();
}
function watchBoxClosed() {
  for (const rec of proposalCards.values()) if (rec.modal) watchToFeed(rec);
}
function watchRedrawn() {
  for (const [key, rec] of proposalCards) {
    if (rec.p.session !== SESSION) proposalCards.delete(key);
    else if (!rec.modal) watchToFeed(rec);
  }
}
$("watchFor").onclick = () => openWatch();
$("firstRunWatch").onclick = () => openWatch();
$("watchRead").onclick = () => { readWatch().catch((e) => watchSay(String(e), true)); };
$("watchClose").onclick = () => watchDialog().close();
watchDialog().addEventListener("close", watchBoxClosed);
$("watchText").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); $("watchRead").onclick(); } });

(async () => {
  $("input").value = savedDraft();
  autoGrow();
  if (!phone()) $("input").focus();
  setAllWork(allOpen);
  await refresh();
  const hist = await api("/history");
  for (const m of hist.messages || []) renderMessage(m, false);
  historyDrawn = true;
  drawProposals();
  feed.scrollTop = feed.scrollHeight;
  seen = hist.seq ?? 0;
  epoch = hist.epoch;

  checkStream = (s) => {
    if (resyncing || swapPending || !s || !s.epoch) return;
    if (s.epoch !== epoch) {
      epoch = s.epoch;
      seen = s.seq ?? seen;
      behind = 0;
      void resync(reloadReason()).catch(() => {});
      return;
    }
    if ((s.seq ?? 0) > seen) behind++;
    else behind = 0;
    if (behind >= 2) {
      behind = 0;
      void resync("the connection dropped — the conversation above was reloaded").catch(() => {});
    }
  };

  let es, opening = false;
  const openStream = async () => {
    if (es || opening) return;
    opening = true;
    const k = await api("/key", { for: "events" });
    opening = false;
    if (es) return;
    if (!k.key) {
      setTimeout(() => openStream().catch(() => {}), 3000);
      return;
    }
    const source = new EventSource("/c/" + SESSION + "/events?key=" + k.key);
    es = source;
    source.onmessage = (e) => {
      const ev = JSON.parse(e.data);
      if (Date.now() - markedAt > 2000) markOpenRead();
      applyEvent(ev);
    };
    source.onerror = () => {
      refresh().catch(() => {});
      if (es !== source || source.readyState !== 2) return;
      es = undefined;
      setTimeout(() => openStream().catch(() => {}), 3000);
    };
    source.onopen = () => refresh();
  };
  await openStream();
  let parking;
  document.addEventListener("visibilitychange", () => {
    clearTimeout(parking);
    if (document.visibilityState === "hidden") {
      parking = setTimeout(() => {
        if (!es || document.visibilityState !== "hidden") return;
        es.close();
        es = undefined;
        statusEl.textContent = "paused in background";
      }, STREAM_PARK_MS);
    } else if (!es) {
      openStream().catch(() => {});
      refresh().catch(() => {});
    }
  });
  setInterval(refresh, 8000);
})();
