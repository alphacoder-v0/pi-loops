/** Only a first visit's page carries the token. Any other load trades for it below (tokenReady). */
let TOKEN = "__TOKEN__";
/**
 * Handed over once, with the device cookie, on a first visit. It is kept in localStorage, which
 * belongs to this origin and its port: a server on another port receives the cookie, never this.
 */
const DEVICE_SECRET = "__DEVICE_SECRET__";
const DEVICE_KEY = "__DEVICE_KEY__";
/** The conversation this page shows. Its routes are under /c/<id>/; pi moving to another one moves it. */
let SESSION = "__SESSION__";
/** The version this page was served by. The server says its own in /state; a difference is age. */
const PAGE_VERSION = "__VERSION__";
try {
  if (DEVICE_SECRET) localStorage.setItem(DEVICE_KEY, DEVICE_SECRET);
} catch (e) {
  // Storage blocked: this tab works, and the next load of this browser meets the door.
}
/**
 * The token, for a page served without it: the device cookie goes with the request on its own, and
 * the secret goes in a header. Refused, the server has cleared the cookie, so loading again shows
 * the door rather than a page that cannot do anything.
 */
const tokenReady = TOKEN
	? Promise.resolve()
	: fetch("/c/" + SESSION + "/token", { method: "POST", headers: { "x-pi-web-device-secret": (() => { try { return localStorage.getItem(DEVICE_KEY) || ""; } catch (e) { return ""; } })() } })
			.then(async (r) => {
				const b = await r.json();
				if (b && typeof b.token === "string") TOKEN = b.token;
				else if (r.status === 401 || r.status === 403) location.reload();
			})
			// Not answered at all: pi-loops is restarting or gone. Loading again is the retry.
			.catch(() => setTimeout(() => location.reload(), 3000));
/**
 * One request, and always a value.
 *
 * Most callers here are fire-and-forget — a queue cleared, a level set, a job run now — and a
 * rejected fetch in one of those is a promise nobody is waiting on. The terminal catch is what
 * makes "always a value" true: every caller can read success and error whether the request
 * failed at the server or never left the browser.
 */
const requestJson = (send) => {
	// Sent at once when the token is here, so a request leaves in the order it was made.
	return (TOKEN ? send() : tokenReady.then(send)).then((r) => r.json()).catch((e) => ({ success: false, error: String(e), unreachable: true }));
};
const api = (p, b) => {
	return requestJson(() => fetch("/c/" + SESSION + p, b === undefined
		? { headers: { "x-pi-web-token": TOKEN } }
		: { method: "POST", headers: { "x-pi-web-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify(b) }));
};
// Opened at the bare address, or with a spent open key, pairing code or token in the query: show
// this conversation's own address, which a reload or a bookmark comes back to.
if (location.pathname === "/" || location.search) history.replaceState(null, "", "/c/" + SESSION + "/" + (location.hash || ""));
const $ = (id) => document.getElementById(id);
const feed = $("feed"), statusEl = $("status");
/** How long a tab stays subscribed after it goes into the background. */
const STREAM_PARK_MS = 15000;
/** How long a send may take before the page says that it is taking long. */
const SEND_WATCHDOG_MS = 6000;
let state = {}, cwd = "", busy = false, atBottom = true, takesImages = true;
// Whether the first state answer is in: before it, what a project holds is only half read.
let stateSeen = false;
/** Every proposal GET /watch listed last, as `kind:id`: the Loops panel says `proposed` of these, not `disabled`. */
let proposedKeys = new Set();
/** pi-loops did not answer the last poll: the page keeps what it had, says so once, and sends nothing. */
let down = false;
/** Installed once the stream is up; until then a poll has nothing to compare against. */
let checkStream;

feed.addEventListener("scroll", () => {
  atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  if (atBottom) $("newer").hidden = true;
});
/**
 * Following the bottom, but only while you are at it: an update must not yank the page while you
 * are reading back through it. The cost of that is silence — a reply arrives, a tool finishes, and
 * nothing on screen says so — which is what the pill is for.
 */
const scroll = () => {
  if (atBottom) {
    feed.scrollTop = feed.scrollHeight;
    $("newer").hidden = true;
  } else {
    $("newer").hidden = false;
  }
};

/**
 * Text on its way to the screen. pi's session carries whatever was written to it, and plenty of
 * that was written for a terminal: an extension's startup banner, a coloured diff, a spinner. A
 * browser has no terminal to interpret those, so without this you read the escape codes themselves
 * — ESC[38;5;240m before every box character. Stripped rather than rendered: colour is not what
 * those bytes are here for, and a page that executes terminal control sequences is a worse idea.
 */
function plain(s) {
  return String(s ?? "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[[(][0-9;?]*[ -\/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    // Bidi embeddings, overrides and isolates: invisible characters that reorder the line drawn
    // around them. A session named "delete\u202e evil red" draws as "deleteder live" — a different
    // conversation from the one that would open, in the control that decides which one opens. The
    // marks ordinary mixed-direction text uses (U+200E, U+200F) are left alone; these are the ones
    // whose only use on a line of someone else's text is to make it say something else.
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "");
}

/**
 * A QR code, so a phone is pointed at the screen instead of typing a token.
 *
 * Byte mode, error correction level M, versions 1 to 6 — 106 characters, which is more than any
 * address this prints. Verified against a real decoder (OpenCV) at every length up to that, not
 * against another encoder: what matters is whether a scanner reads it.
 *
 */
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
    // The coefficients run highest power first, so multiplying by x keeps each index and
    // multiplying by a constant moves one to the right. Written the other way round this builds
    // the reverse polynomial, which produces plausible-looking parity that no scanner accepts.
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
  push(4, 4);            // byte mode
  push(bytes.length, 8); // count, 8 bits for versions 1-9
  for (const b of bytes) push(b, 8);
  return { bits, length: bytes.length };
}

/** The data words in blocks, each with its own error correction, then both halves interleaved. */
function interleaved(words, dataWords, version) {
  const n = BLOCKS[version];
  const short = Math.floor(dataWords / n);
  const long = dataWords % n; // that many blocks at the end carry one extra data codeword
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
  return out;
}

function encode(text) {
  const { bits, length } = bitsOf(text);
  const version = CAP.findIndex((c, i) => i > 0 && c >= length);
  if (version < 1) return undefined; // longer than this encoder covers
  const dataWords = TOTAL[version] - BLOCKS[version] * ECPB[version];
  for (let i = 0; i < 4 && bits.length < dataWords * 8; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const words = [];
  for (let i = 0; i < bits.length; i += 8) words.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  for (let pad = 0; words.length < dataWords; pad++) words.push(pad % 2 ? 0x11 : 0xec);

  return { version, size: 17 + version * 4, words: interleaved(words, dataWords, version) };
}


const FORMAT_MASK = 0x5412;

function formatBits(mask) {
  // EC level M is 00; the five data bits are that plus the mask, extended by BCH(15,5).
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

/** The module a finder's (dr, dc) is: light at the edge, dark on the ring and the core, light between. */
function finderBit(dr, dc) {
  const edge = dr === -1 || dr === 7 || dc === -1 || dc === 7;
  const ring = dr === 0 || dr === 6 || dc === 0 || dc === 6;
  const core = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
  return edge ? 0 : ring || core ? 1 : 0;
}

function finder(grid, r, c) {
  for (let dr = -1; dr <= 7; dr++) {
    for (let dc = -1; dc <= 7; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= grid.size || cc >= grid.size) continue;
      place(grid, rr, cc, finderBit(dr, dc));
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
  place(grid, s - 8, 8, 1); // the dark module, always set
}

/** The 5x5 alignment pattern centred on (r, c): light ring inside dark. */
function alignRing(grid, r, c) {
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const ring = Math.max(Math.abs(dr), Math.abs(dc));
      place(grid, r + dr, c + dc, ring === 1 ? 0 : 1);
    }
  }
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
      if (grid.m[r][c] !== -1) continue; // never on top of a finder
      alignRing(grid, r, c);
    }
  }
  reserveFormat(grid);
  return grid;
}

/** One pair of columns, bottom up or top down: what one zigzag pass places, as the bit index after it. */
function fillPair(grid, right, up, bits, at) {
  const s = grid.size;
  for (let step = 0; step < s; step++) {
    const row = up ? s - 1 - step : step;
    for (const col of [right, right - 1]) {
      if (grid.m[row][col] !== -1) continue;
      grid.m[row][col] = at < bits.length ? bits[at++] : 0;
    }
  }
  return at;
}

/** The zigzag: two columns at a time, right to left, skipping the timing column. */
function fill(grid, words) {
  const bits = [];
  for (const w of words) for (let i = 7; i >= 0; i--) bits.push((w >> i) & 1);
  const s = grid.size;
  let at = 0;
  let up = true;
  for (let right = s - 1; right > 0; right -= 2) {
    if (right === 6) right = 5; // the vertical timing pattern is not a data column
    at = fillPair(grid, right, up, bits, at);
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

/** What one row or column scores for its runs of five or more of one colour. */
function runScore(line, s) {
  let score = 0;
  let run = 1;
  for (let j = 1; j < s; j++) {
    if (line[j] === line[j - 1]) run++;
    else { if (run >= 5) score += run - 2; run = 1; }
  }
  if (run >= 5) score += run - 2;
  return score;
}

/** Rule 1 of the mask score: runs of five or more of the same colour, in both directions. */
function penaltyRuns(m, s) {
  let score = 0;
  for (let i = 0; i < s; i++) for (const line of [m[i], m.map((row) => row[i])]) score += runScore(line, s);
  return score;
}

/** Rule 2 of the mask score: every 2x2 block of one colour. */
function penaltyBlocks(m, s) {
  let score = 0;
  for (let r = 0; r < s - 1; r++) for (let c = 0; c < s - 1; c++) {
    const v = m[r][c];
    if (v === m[r][c + 1] && v === m[r + 1][c] && v === m[r + 1][c + 1]) score += 3;
  }
  return score;
}

/** Rule 3 of the mask score: the finder-like pattern, which must not appear in the data. */
function penaltyFinder(m, s) {
  const A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
  const B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
  const matches = (line, at, pat) => pat.every((v, k) => line[at + k] === v);
  let score = 0;
  for (let i = 0; i < s; i++) {
    const row = m[i];
    const col = m.map((r) => r[i]);
    for (let j = 0; j + 11 <= s; j++) {
      for (const line of [row, col]) if (matches(line, j, A) || matches(line, j, B)) score += 40;
    }
  }
  return score;
}

/** Rule 4 of the mask score: how far the proportion of dark modules is from half. */
function penaltyDark(m, s) {
  let dark = 0;
  for (const row of m) for (const v of row) dark += v;
  return Math.floor(Math.abs((dark * 100) / (s * s) - 50) / 5) * 10;
}

function penalty(m, s) {
  return penaltyRuns(m, s) + penaltyBlocks(m, s) + penaltyFinder(m, s) + penaltyDark(m, s);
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
    // Two copies, so a damaged corner still leaves the mask readable. Bit 0 is the least
    // significant, and the two copies walk the corner in opposite directions.
    for (let i = 0; i < 6; i++) m[i][8] = at(i);
    m[7][8] = at(6);
    m[8][8] = at(7);
    m[8][7] = at(8);
    for (let i = 9; i < 15; i++) m[8][14 - i] = at(i);
    for (let i = 0; i < 7; i++) m[8][s - 1 - i] = at(i);
    for (let i = 7; i < 15; i++) m[s - 15 + i][8] = at(i);
    m[s - 8][8] = 1; // the dark module is not part of the format bits and is always set
    const score = penalty(m, s);
    if (!best || score < best.score) best = { score, m, mask };
  }
  return { size: s, version: data.version, mask: best.mask, m: best.m };
}

const qrMatrix = (text) => matrixWithMask(text, undefined);

/*
 * A small Markdown renderer. A model writes Markdown whether or not the front end reads it, so a
 * page that shows the source is showing you asterisks and pipes where a list and a table were
 * meant. This covers what actually turns up in a reply: fenced code, headings, lists, quotes,
 * rules, and inline code, emphasis and links.
 *
 * Everything is escaped before anything is added — by esc(), the same one the panel uses, because
 * there was a second copy of it here and two escape tables is one too many — and the only attribute
 * this ever writes is an href that had to survive a scheme check first. A reply is not trusted
 * input: it is whatever the model was persuaded to write, and a tool result inside it is whatever a
 * web page said.
 */

/** http and https and nothing else: javascript: and data: are both a way to run code from a link. */
function safeHref(url) {
  const trimmed = String(url ?? "").trim();
  // The placeholder marker means a code span was taken out of this URL and will be put back after
  // the attribute is written — so the address would not be the one the link says. Leave it as text.
  if (trimmed.includes("\u0000")) return "";
  return /^https?:\/\//i.test(trimmed) ? esc(trimmed) : "";
}

/**
 * A path the session wrote, turned into something you can look at.
 *
 * A reply that says "I put the chart in ./out/chart.png" is a reply you cannot see the chart in.
 * Anything that is not an absolute URL is treated as a path relative to the session's directory
 * and handed to /file, which decides whether it exists, whether it is inside, and whether it is a
 * kind of thing worth showing — none of which the page is in a position to know. This is the path
 * as /file is asked for it, written into data-file: the address itself needs a key (fileUrl).
 */
function filePath(url) {
  const trimmed = String(url ?? "").trim();
  if (!trimmed || trimmed.includes("\u0000")) return "";
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return ""; // a scheme of its own
  return trimmed.replace(/^\.\//, "");
}

/**
 * The address of one file, with a key minted for that path. No token in it: a page the model wrote,
 * opened from one of these, can read its own address, and the key is spent by the load that opens it.
 */
async function fileUrl(p) {
  const r = await api("/key", { for: "file", path: p });
  return r && r.key ? "/c/" + SESSION + "/file?path=" + encodeURIComponent(p) + "&key=" + r.key : "";
}

const fileImg = (p, alt) => '<img data-file="' + esc(p) + '" alt="' + esc(alt) + '">';
const fileLink = (p, inner) => '<a data-file="' + esc(p) + '" href="#" class="file">' + inner + "</a>";

/** A file link, opened: a key first, then the file in a tab of its own. */
async function openFile(p) {
  const u = await fileUrl(p);
  if (u) window.open(u, "_blank", "noopener");
}

/** The whole of a code span, and nothing but a path. */
const ONLY_A_PATH = /^(?:~\/|\.{0,2}\/)[^\s<>"']+\.(?:png|jpe?g|gif|webp|avif|svg|pdf|html?|txt|md|csv|json)$/i;

/**
 * A path written in prose, rather than as a link.
 *
 * "I put it in /home/you/Downloads/report.html" is how a model actually says where something is,
 * and until now that was a sentence with a dead end in it. Only paths that name a file this can
 * show — the extension list, the same one the server enforces — so ordinary words with slashes in
 * them are left alone.
 */
const PREVIEWABLE = /(^|[^\w\/~.-])((?:~\/|\.{0,2}\/)[^\s)<>"'，。；：]+\.(?:png|jpe?g|gif|webp|avif|svg|pdf|html?|txt|md|csv|json))(?=$|[^\w-])/gi;

function linkPathsInProse(html) {
  // Only the text between tags: run over the whole string and it would find the paths inside the
  // href attributes it has just written. And not inside a link, where it would nest one in another.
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
  // Code spans first and put back last, so nothing inside them is read as markup.
  const spans = [];
  let out = String(text).replace(RE_CODESPAN, (_, code) => {
    spans.push(code);
    return "\u0000" + (spans.length - 1) + "\u0000";
  });
  out = esc(out)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    // Images first, or the link rule would eat them: ![alt](src) is a link with a bang in front.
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
  /**
   * And a code span that is *only* a path is a path.
   *
   * Backticks around a filename is how a model writes one — I put it in, then the path in them —
   * and treating that as a literal string to be left alone was a rule that fired on exactly the
   * case it was meant to serve. A span with anything else in it is still a literal string, and a
   * path inside a fenced block is still code.
   */
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => {
    const raw = String(spans[Number(i)] ?? "").trim();
    const file = ONLY_A_PATH.test(raw) ? filePath(raw) : "";
    if (!file) return "<code>" + esc(spans[Number(i)]) + "</code>";
    if (/\.(png|jpe?g|gif|webp|avif|svg)$/i.test(raw)) return fileImg(file, raw);
    return fileLink(file, "<code>" + esc(raw) + "</code>");
  });
}

/** One table row into its cells: the outer pipes are optional, the inner ones are the separator. */
function cells(line) {
  return line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

function markdownToHtml(src) {
  const lines = String(src ?? "").split("\n");
  const html = [];
  // The lists open at this point, outermost first, each with the indent of its items: an item
  // indented past the innermost one opens a list inside that item.
  const lists = [];
  let para = [];
  const flushPara = () => { if (para.length) { html.push("<p>" + inlineMd(para.join("\n")) + "</p>"); para = []; } };
  const closeList = () => html.push("</li></" + lists.pop().tag + ">");
  const flushList = () => { while (lists.length) closeList(); };
  // A fenced block, through its closing fence: the lines inside verbatim, escaped.
  const fenceBlock = (fence, at) => {
    flushPara(); flushList();
    const body = [];
    let i = at;
    for (i++; i < lines.length && !RE_FENCE.test(lines[i]); i++) body.push(lines[i]);
    html.push('<pre class="code"' + (fence[1] ? ' data-lang="' + esc(fence[1]) + '"' : "") + "><code>" + esc(body.join("\n")) + "</code></pre>");
    return i;
  };
  // A table is the one block that needs the line after it to be recognised at all: the divider is
  // what separates a header row from a paragraph that happens to contain pipes.
  const tableAhead = (line, i) => line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(lines[i + 1]) && lines[i + 1].includes("-");
  const tableBlock = (line, at) => {
    flushPara(); flushList();
    const aligns = cells(lines[at + 1]).map((c) => (/^:.*:$/.test(c) ? "center" : c.startsWith(":") ? "left" : c.endsWith(":") ? "right" : ""));
    const head = cells(line);
    const body = [];
    let i = at;
    for (i += 2; i < lines.length && lines[i].includes("|"); i++) body.push(cells(lines[i]));
    const cell = (tag, text, n) => "<" + tag + (aligns[n] ? ' style="text-align:' + aligns[n] + '"' : "") + ">" + inlineMd(text) + "</" + tag + ">";
    html.push(
      "<table><thead><tr>" + head.map((c, n) => cell("th", c, n)).join("") + "</tr></thead><tbody>" +
        body.map((r) => "<tr>" + r.map((c, n) => cell("td", c, n)).join("") + "</tr>").join("") +
        "</tbody></table>",
    );
    return i - 1;
  };
  // One list item: closing what it outdents, opening what it nests, as the indentation says.
  const listItem = (item, line) => {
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
  };
  // A heading, a rule, a quote: the one-line blocks, or undefined for the rest.
  const simpleBlock = (line) => {
    const head = /^(#{1,4})\s+(.*)$/.exec(line);
    if (head) return "<h" + (head[1].length + 2) + ">" + inlineMd(head[2]) + "</h" + (head[1].length + 2) + ">";
    if (/^\s*([-*_])\s*\1\s*\1[-*_\s]*$/.test(line)) return "<hr>";
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) return "<blockquote>" + inlineMd(quote[1]) + "</blockquote>";
    return undefined;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = RE_FENCE.exec(line);
    if (fence) { i = fenceBlock(fence, i); continue; }
    const simple = simpleBlock(line);
    if (simple !== undefined) { flushPara(); flushList(); html.push(simple); continue; }
    if (tableAhead(line, i)) { i = tableBlock(line, i); continue; }
    const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) { listItem(item, line); continue; }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    para.push(line);
  }
  flushPara(); flushList();
  return html.join("");
}

/**
 * Copy, which on a phone is the difference between having a command and retyping it. The clipboard
 * API needs a secure context, and http://192.168.x.x is not one — so there is a fallback, and it is
 * the only reason this is more than one line.
 */
function copyBtn(getText) {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = "Copy";
  b.title = "Copy this message";
  copyOnClick(b, getText);
  return b;
}

/** Make `b` copy what `getText` returns when clicked, and say on itself whether it did. Every copy button of the page. */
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
      b.textContent = "Copied";
    } catch (_) {
      b.textContent = "Copy failed";
    }
    setTimeout(() => { b.textContent = label; }, 1400);
  };
}

/**
 * Long text, cut, saying how much there was.
 *
 * Three places cap what they show — a tool result, an extension's message, pi's dying words — and
 * they reported the drop three different ways, one of them not at all: a result that stopped at 8000
 * characters looked like a result that ended there. A cap that hides its own existence is a lie
 * about the output.
 *
 * Counted and cut in characters, which is what the message says and what capChars in src/protocol.ts
 * and previewText in src/session-head.ts have always counted. String.length is code units, so an
 * emoji is two of them: the count came out larger than what was shown, and a cut between the two
 * halves of one left half a character, which a browser draws as a replacement glyph.
 */
function capped(text, n) {
  const chars = Array.from(String(text ?? ""));
  return chars.length > n ? chars.slice(0, n).join("") + "\n… (" + chars.length + " chars)" : chars.join("");
}

/** `1 loop`, `2 loops`: a count a person reads, as src/plural.ts says it (the page cannot import it). */
function plural(n, one, many) {
  return n + " " + (n === 1 ? one : many || one + "s");
}

/**
 * Long text cut at n characters, with an ellipsis only when something was dropped.
 *
 * The work row's live line — a tool call, a note, the thinking arriving — cut with String.slice,
 * which counts UTF-16 code units: an emoji-heavy preview came out about half as long as its n, and a
 * cut could land between the two halves of one, leaving a lone surrogate the browser draws as a
 * replacement glyph. The feed's caps (above) count characters for the same reason.
 */
function clipChars(text, n) {
  const chars = Array.from(String(text ?? ""));
  return chars.length > n ? chars.slice(0, n).join("") + "…" : chars.join("");
}

/** Replace a row's plain text with its rendered Markdown, keeping the source for the copy button. */
function mdInto(el, text) {
  el.raw = text;
  el.className = "md";
  el.innerHTML = markdownToHtml(plain(text));
  // A picture the session made is fetched with a key of its own, minted as it is drawn.
  for (const img of el.querySelectorAll?.("img[data-file]") ?? []) {
    fileUrl(img.dataset.file)
      .then((u) => { if (u) img.src = u; })
      .catch(() => {});
  }
  // A page written into the conversation is a page you cannot look at. This opens it — sandboxed,
  // served back by this process, never rendered inside this document.
  for (const pre of el.querySelectorAll?.('pre.code[data-lang="html"]') ?? []) {
    // Read before the button goes in, or the word "preview" ends up inside the page it opens.
    const source = pre.textContent;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "preview";
    b.textContent = "Preview";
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

/** The clock, on hover: a long session has no other answer to "when". */
function stamp(el) {
  // The tooltip is for a mouse. A touch screen has no hover, so the same time is also kept where
  // the stylesheet can show it under the block (the pointer:coarse rule beside the copy button's).
  const t = clock(Date.now());
  el.title = t;
  el.dataset.when = t;
  return el;
}

/**
 * A reply the model call failed on, as pi saved it: one error row. pi tries a failed call again and
 * saves each try, so the tries that follow with the same error count on that row.
 */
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
/** A long brief folded to its first sentence: the summary opens and shuts the whole text. */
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
  // The answer that follows a turn's work shares its row: the label and its copy button go into
  // the summary, so "ASSISTANT" and "6 steps · thinking, bash" are one line, not two — and the
  // stretch continues past the answer rather than being cut in two.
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
      // Only where there is something worth copying: a status line is not.
      if (cls === "" || cls === "tool" || cls === "user") r.append(copyBtn(() => b.raw ?? b.textContent ?? ""));
      el.append(r);
    }
  }
  if (text) b.textContent = plain(text);
  el.append(b);
  if (!shared) endToolGroup();
  feed.append(stamp(el));
  scroll();
  // The first message ends the first run; an error or a notice of the page's own does not.
  if (saidRow(el)) drawStarters();
  return b;
}
/** Calls with no result yet, so a result can be given to the call that made it. */
const openCalls = [];

function argSummary(args) {
  if (typeof args === "string") return args;
  const o = args ?? {};
  // The first string that looks like the subject: a command, a path, a pattern.
  for (const k of ["command", "cmd", "path", "file_path", "filePath", "pattern", "query", "url", "id"]) {
    if (typeof o[k] === "string" && o[k]) return o[k];
  }
  const first = Object.values(o).find((v) => typeof v === "string" && v);
  return first ?? Object.keys(o).join(", ");
}

/** The stretch of work being collected right now, or nothing between them. */
let toolGroup;

/**
 * The stretch of work being collected, made if there is not one.
 *
 * Thinking and tool calls arrive interleaved — think, read, think, run, think — and each one used to
 * take a row of the conversation. A turn that reads four files and runs two commands spent six rows
 * saying so, and a long agentic turn was thirty rows of plumbing around three sentences of answer;
 * the conversation is the thing being read. Consecutive steps collect into one block instead: while
 * it is happening its summary is the step that is happening, so you can still see what it is doing,
 * and when the answer arrives it closes into "6 steps · thinking, read, bash". Everything is still
 * there, one click in. Anything that is not part of the work — a reply, a message, a notice — ends
 * the stretch.
 */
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

/** While a turn runs, the line says what is happening; afterwards, what happened. */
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

/** Anything that is not part of the work ends the stretch: an answer, a message, a notice. */
function endToolGroup() {
  if (toolGroup) describeGroup(toolGroup, "");
  toolGroup = undefined;
}

/**
 * Every stretch of work at once, because that is how a person reads them: either the conversation
 * on its own, or the whole of what went into it. The choice is kept in this browser.
 */
let allOpen = remembered("work", "closed") === "open";

function setAllWork(open) {
  allOpen = open;
  remember("work", open ? "open" : "closed");
  for (const d of feed.querySelectorAll?.("details.work") ?? []) d.open = open;
  const b = $("expand");
  b.textContent = open ? "▾" : "▸";
  b.append(textEl("span", "lbl", " Steps"));
}

/**
 * The image types an <img> will actually render, and so the only ones a data: URL here may claim.
 *
 * Both ends of the page need it: a type out of a tool result is whatever some web page said, and a
 * type off the clipboard is whatever the source application wrote. One list for all three ways in —
 * the file picker's accept list, a paste, and a tool result — so nothing is sent under a type it is not.
 */
const IMAGE_TYPE = /^image\/(png|jpeg|gif|webp|avif)$/;

/** One image content block, as an image. The data is base64 in the message; nothing is fetched. */
function imageOf(c) {
  const img = document.createElement("img");
  img.className = "shot";
  img.loading = "lazy";
  img.alt = "image";
  const type = IMAGE_TYPE.test(c.mimeType || "") ? c.mimeType : "image/png";
  img.src = "data:" + type + ";base64," + String(c.data).replace(/[^A-Za-z0-9+/=]/g, "");
  return img;
}

/**
 * A tool call and what it returned are one block, and it is closed.
 *
 * They used to be two rows, both open: the arguments as a block of JSON, then however many thousand
 * characters came back. One shell command could push the conversation off the screen, and on a phone
 * it did. The summary is the line that matters — which tool, on what — and the rest is one tap away.
 */
function toolRow(name, args, id, orphan) {
  const el = document.createElement("details");
  el.className = "row tool";
  const sum = document.createElement("summary");
  const what = document.createElement("span");
  what.className = "what";
  const state = document.createElement("span");
  state.className = "state";
  el.state = state;
  // Copying a tool call means copying what it ran and what came back, which is the pair of things
  // you paste into a bug report.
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
  // A block made to hold an orphan result is not waiting for one. Registering it here is what used
  // to break the pairing for everything after it.
  if (!orphan) {
    openCalls.push({ id, name, el });
    if (openCalls.length > 100) openCalls.shift();
  }
  scroll();
  return el;
}

/**
 * Which call a result belongs to.
 *
 * By id when there is one, because two calls to the same tool can finish in either order and a
 * queue keyed on the name would hand each one the other's output. By name only as a fallback, and
 * a result that matches nothing gets a block of its own rather than corrupting the list — the
 * earlier version pushed that orphan onto the queue it had just failed to find, and every later
 * result for that tool was off by one for the life of the tab.
 */
function claimCall(id, name) {
  let at = id ? openCalls.findIndex((c) => c.id === id) : -1;
  if (at === -1) at = openCalls.findIndex((c) => c.name === name);
  if (at === -1) return undefined;
  return openCalls.splice(at, 1)[0].el;
}

/** Nothing is coming for these now. They stop claiming to be running, and stop being remembered. */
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
/**
 * Thinking is closed, and clicking opens it — which it always was. What it was missing is a reason
 * to click: a line saying only "thinking" hides an unknown amount of unknown text. The summary
 * carries the first of it and how much there is, so the choice is an informed one.
 */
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
  // Kept up to date as the deltas arrive, and it is the closed state that shows it.
  p.onGrow = () => {
    const text = p.textContent.replace(/\s+/g, " ").trim();
    peek.textContent = text ? " · " + clipChars(text, 90) : "";
    describeGroup(d.parentElement?.classList?.contains("work") ? d.parentElement : undefined, "thinking · " + clipChars(text, 90));
  };
  // Thinking is part of the work, not a separate row of the conversation.
  const group = toolGroupFor();
  group.names.push("thinking");
  group.append(d);
  scroll();
  return p;
}

let blocks = new Map();
const blockAt = (key, make) => { if (!blocks.has(key)) blocks.set(key, make()); return blocks.get(key); };
/** Append a delta, keeping the raw text: an escape sequence can be split across two of them. */
function grow(el, delta) {
  el.raw = (el.raw || "") + delta;
  el.textContent = plain(el.raw);
  el.onGrow?.();
}

function handleMessageUpdate(ev) {
  const d = ev.assistantMessageEvent || {};
  if (d.type === "text_delta") grow(blockAt("t" + d.contentIndex, () => row("", "assistant", "")), d.delta);
  else if (d.type === "thinking_delta") grow(blockAt("k" + d.contentIndex, thinkRow), d.delta);
  else if (d.type === "toolcall_start") blockAt("c" + d.contentIndex, () => toolRow(d.toolName, "", d.toolCallId ?? d.id));
  else if (d.type === "toolcall_end" && d.toolCall) blocks.get("c" + d.contentIndex)?.setArgs(d.toolCall.arguments);
}

function handleMessageEnd(ev) {
  // Markdown is rendered once the message is whole. Half a fenced block is not a fenced block,
  // and re-parsing on every delta would rewrite the DOM under a finger that is scrolling it.
  for (const [key, el] of blocks) if (key[0] === "t" && el.raw) mdInto(el, el.raw);
  if (ev.message && ev.message.role === "assistant") lastReply = (ev.message.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  renderMessage(ev.message, true);
}

function handleSendFailed(ev) {
  // A message pi refused comes back where it was typed, with the reason, ahead of anything typed since.
  const input = $("input");
  input.value = ev.text + (input.value ? "\n" + input.value : "");
  images = ev.images || []; drawThumbs(); autoGrow(); saveDraft();
  row("err", "Not sent", ev.error || "pi did not take it");
  refresh();
}

function handleEntryAppended(ev) {
  // A run card the page's pi saved: drawn as it lands, as a reload draws it from the transcript.
  if (ev.entry?.type === "custom" && ev.entry.customType === "pi-loops:view") renderMessage({ role: "pi-loops:view", id: ev.entry.id, title: ev.entry.data?.title, lines: ev.entry.data?.lines }, true);
  if (ev.entry?.type === "custom") refresh();
}

function handleCompactionEnd(ev) {
  // A compaction you asked for is reported by the call that asked for it. This line is for the
  // one pi does on its own when the context fills up — and it used to say "context compacted"
  // for that one whether it had worked, been aborted, or failed, and say it a second time over
  // the top of a manual one that had just reported the opposite.
  if (ev.reason !== "manual") row("notice", "", compactionLine(ev.result, ev.aborted, ev.errorMessage, true));
  refresh();
}

function handlePiExit(ev) {
  busy = false;
  // pi-loops stopped this pi itself (it is stopping, or the pi sat idle): not a fault to report.
  if (ev.asked) { setStatus(); return; }
  statusEl.textContent = "pi exited";
  // The reason belongs on the page. Anything else means reading a terminal you may have opened
  // this window precisely to avoid.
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
}

function handle(ev) {
  switch (ev.type) {
    case "agent_start": busy = true; setStatus(); break;
    case "agent_end": busy = false; endOpenCalls(); setStatus(); refresh(); refreshList().catch(() => {}); watchTurnEnded(); break;
    case "message_start": blocks = new Map(); break;
    case "message_update": handleMessageUpdate(ev); break;
    case "message_end": handleMessageEnd(ev); break;
    case "send_failed": handleSendFailed(ev); break;
    case "extension_ui_request": onAsk(ev); break;
    // The terminal that holds this conversation finished a turn, and the server read the file again:
    // numbered like every event, so the one after it is no gap.
    case "reread": void resync(plain(str(ev.why)) || "the conversation above was read again").catch(() => {}); break;
    case "entry_appended": handleEntryAppended(ev); break;
    case "compaction_end": handleCompactionEnd(ev); break;
    case "pi_exit": handlePiExit(ev); break;
  }
}

/**
 * What you typed, drawn here the moment you sent it — and sent back by pi when it lands, because a
 * front end that joined later has to see it too. Both are right; showing both is not. Each message
 * drawn locally is remembered until its echo arrives and cancels it.
 */
const drewLocally = [];
function alreadyDrawn(text) {
  const at = drewLocally.indexOf(text);
  if (at === -1) return false;
  drewLocally.splice(at, 1);
  return true;
}

/** The pi-loops:view entries in the feed, by id; emptied with the feed. */
const drawnViews = new Set();

/** A run card, or a view a terminal wrote (/cron, /inbox): one notice, as text. Once by its entry id: a card saved while /history was read is in the transcript and arrives as an event too. */
function renderViewMessage(message) {
  if (message.id !== undefined) {
    if (drawnViews.has(str(message.id))) return;
    drawnViews.add(str(message.id));
  }
  const lines = Array.isArray(message.lines) ? message.lines.map(str) : [];
  row("notice view", "", capped([str(message.title), ...lines].join("\n"), 4000));
}

/** A user message's text and how many images it carries, however the content is shaped. */
function userMessageContent(message) {
  const text = typeof message.content === "string" ? message.content : (message.content || []).filter((c) => c.type === "text").map((c) => c.text).join("");
  const imgs = typeof message.content === "string" ? 0 : (message.content || []).filter((c) => c.type === "image").length;
  return { text, imgs };
}

/** What you sent, shown back. A line saying "[2 image(s)]" is a receipt, not a message. */
function renderUserMessage(message, fromStream) {
  const { text, imgs } = userMessageContent(message);
  const shown = text + (imgs ? "\n[" + plural(imgs, "image") + "]" : "");
  // The Watch box's sentence, echoed: the turn that carries it is the one whose end counts.
  if (fromStream && watchReading && text === watchReading.text) watchReading.turn = true;
  saidFirst(text);
  if (fromStream && alreadyDrawn(shown)) return;
  if (text || imgs) {
    const body = row("user", "you", text);
    for (const c of Array.isArray(message.content) ? message.content : []) {
      if (c?.type === "image" && c.data) body.parentElement.append(imageOf(c));
    }
  }
}

/** A tool's result, with its pictures: a tool that answers with a picture was answering with nothing at all until the image blocks were kept. */
function renderToolResultMessage(message, fromStream) {
  const parts = Array.isArray(message.content) ? message.content : [message.content];
  const text = parts.map((c) => (typeof c === "string" ? c : (c?.text ?? ""))).join("");
  const el = toolResult(message.toolName || "tool", text, message.isError, message.toolCallId ?? message.id);
  for (const c of parts) if (c && c.type === "image" && c.data) el.append(imageOf(c));
  // A create tool's proposal, as it lands: its card is fetched at once.
  if ((message.toolName === "cron_create" || message.toolName === "new_trigger") && fromStream) watchResult(message);
}

/** pi-loops's own turn: a recipe's hand-over is folded to its first sentence, a click opening the rest. */
function renderTurnMessage(message) {
  if (message.display === false) return;
  const text = userMessageContent(message).text;
  // A recipe's hand-over (`/recipe add`, `/recipe update`) and a goal's continuation are long briefs
  // for the model: folded to the first sentence, and a click opens the rest. The continuation's one
  // line a person reads — what is missing — is already held in the goalbar while the goal runs, so
  // the fold keeps nothing back. The row id, in the details and at the head of the text, says it is one.
  const brief = /^(recipe|goal)-/.test(str(message.details?.piLoopsRow?.id)) || /^\[Trigger (recipe|goal)-/.test(text);
  const body = row("user", "pi-loops", brief ? "" : text);
  if (brief) {
    body.append(foldedBrief(text));
    body.raw = text; // the copy button copies the whole brief, folded or not
  }
  for (const c of Array.isArray(message.content) ? message.content : []) {
    if (c?.type === "image" && c.data) body.parentElement.append(imageOf(c));
  }
}

/** A note inside the stretch of work it belongs to, when a tool group is open. */
function noteInGroup(message, shown) {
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
}

/** A promotion pi-loops pushed into the chat ("[Trigger ...] ..."), or another extension message. display:false means the model sees it and the person is not meant to. */
function renderCustomMessage(message) {
  if (message.display === false) return;
  const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
  const shown = capped(text, 4000);
  /**
   * Where it goes depends on when it arrived. An extension that logs what a tool just did — "wrote
   * 166 lines to x.html" — speaks in the middle of a stretch of work, and belongs inside it: as a
   * row of its own it both takes a line and cuts the stretch in two, so six steps and thirty-five
   * become three rows instead of one. A message that arrives between turns is a message.
   */
  if (toolGroup) {
    noteInGroup(message, shown);
    return;
  }
  row("tool", message.customType || "custom", shown);
}

/** An assistant message replayed from the transcript: its text, thinking and tool calls, each as its row. */
function renderAssistantReplay(message) {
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

/**
 * One message onto the screen. fromStream says it arrived live rather than out of the transcript:
 * a live one may be the echo of something this page already drew, and a live assistant message has
 * already been rendered by the deltas that built it.
 */
function renderMessage(message, fromStream) {
  if (!message) return;
  // A try that failed after it said something is a row of its own, under what it said.
  const fail = message.role === "assistant" && message.stopReason === "error";
  if (!fail || (message.content || []).length) failed = undefined;
  if (message.role === "pi-loops:view") {
    renderViewMessage(message);
    return;
  }
  if (message.role === "user") renderUserMessage(message, fromStream);
  else if (message.role === "toolResult") renderToolResultMessage(message, fromStream);
  else if (message.role === "custom" && message.customType === "pi-loops:turn") renderTurnMessage(message);
  else if (message.role === "custom") renderCustomMessage(message);
  else if (message.role === "assistant" && !fromStream) renderAssistantReplay(message);
  if (fail) failedReply(message.errorMessage);
}

/** What pi itself still holds (a slash command or template typed while busy): listed after the rows, labelled "pi". */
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
  // While pi-loops does not answer, the line above the composer and the status bar say so; a third
  // copy here pushed ⋯ out of a phone's header.
  statusEl.textContent = busy && !down ? "working…" : "";
  // One slot: stop while a turn runs, send otherwise. Enter still queues during a turn.
  $("stop").hidden = !busy;
  $("send").hidden = busy;
  $("send").disabled = down;
  // Nothing to undo, compact or go back from in a conversation nothing was said in yet.
  const empty = !busy && !state.messageCount;
  for (const id of ["undo", "compact", "resume"]) $(id).hidden = empty;
  drawQueue();
}

/**
 * What is queued for this session, in the order it runs: your messages and what pi-loops addressed
 * to the conversation, one list, each with its source and a ✕. A message a previous page left
 * behind is offered — "not sent before pi stopped" — with send and discard, and is sent by nobody
 * until you choose. After Stop your own queued messages wait until you send again or press "send
 * queued (n)".
 */
function queueButton(label, title, onclick) {
  const b = document.createElement("button");
  b.type = "button"; b.textContent = label; b.title = title; b.onclick = onclick;
  // A glyph is the button's face, not its name: a screen reader that meets "✕" as the content has
  // nothing to say, and the title only counts when the content is empty. The title here already
  // is what the button does, so a label with no word in it hands the title over as the name.
  if (!/[a-zA-Z0-9]/.test(label)) b.setAttribute("aria-label", title);
  return b;
}

/** One queued request: who it is, what it says, and the buttons its state offers. Stuck: this
 * page's message that nobody took in fifteen seconds (the pi holding the session stands aside,
 * is busy or suspended, or is not interactive); the server writes the line and names the offer.
 * Offered: whole and wrapped, since send vouches for every word of it. */
function queueRow(q, cancel, send, sendHere) {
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
  if (q.offered) line.append(
    queueButton("Send", "Send it now, from this page", send(q.id)),
    queueButton("Discard", "Forget it", cancel(q.id)),
  );
  else if (stuck && stuck.button) {
    const action = stuck.button[0].toUpperCase() + stuck.button.slice(1);
    const hint = "Take it out of the queue and send it to this page's pi, as before 0.24";
    line.append(
      queueButton(action, hint, sendHere(q.id)),
      queueButton("✕", "Cancel this before it runs", cancel(q.id)),
    );
  }
  else line.append(queueButton("✕", "Cancel this before it runs", cancel(q.id)));
  return line;
}

function piQueueRow(text) {
  const line = document.createElement("div");
  line.className = "qrow pi";
  const who = document.createElement("span");
  who.className = "m";
  who.textContent = "pi";
  const what = document.createElement("span");
  what.className = "qtext";
  what.textContent = String(text);
  line.append(who, what);
  return line;
}

function drawQueue() {
  const box = $("queued");
  const list = state.requests || [];
  const inPi = piQueue();
  box.hidden = !list.length && !inPi.length;
  box.innerHTML = "";
  if (box.hidden) return;
  const cancel = (id) => () => api("/queue/cancel", { id }).then(refresh);
  const send = (id) => () => api("/queue/send", id === undefined ? {} : { id }).then(refresh);
  const sendHere = (id) => () => api("/queue/send-here", { id }).then(refresh);
  for (const q of list) box.append(queueRow(q, cancel, send, sendHere));
  for (const text of inPi) box.append(piQueueRow(text));
}

// Quotes included: the sidebar interpolates a job id into an attribute, and jobs.json is a file on
// disk, not something this page gets to assume is well formed.
const ESCAPES = { "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" };
function esc(s) { return String(s ?? "").replace(/[<>&"']/g, (c) => ESCAPES[c]); }
// A count out of a JSON file is a number only if the file says so: a run count holding an img tag
// with an onerror handler is a perfectly valid file, and interpolating it raw reaches the DOM.
function num(n) { return Number.isFinite(Number(n)) ? Number(n) : 0; }
// And .slice() is a string method: a job whose lastError is a number, or which has no id at all,
// is a file this page has to draw, not a reason for the whole panel to stop redrawing.
function str(v) { return v === undefined || v === null ? "" : String(v); }

/**
 * Escape, and strip what escaping does not stop.
 *
 * esc() keeps a name out of the markup; it does nothing about a bidi override, which is invisible and
 * reorders the line drawn around it, or a C0 control, which can blank what follows. Every string in
 * this panel comes off the disk (jobs.json, triggers.json) or out of pi (a snapshot, a dialog), so
 * every one of them goes through both. A job named "backup\u202e evil" must draw as what it is.
 */
function safeText(v) { return esc(plain(str(v))); }

// Which cards were open when the panel last drew. The panel is rebuilt as one string and assigned
// every eight seconds, so the open flag has nowhere to live but here: read before the draw, restore
// after it, and a card toggled between draws updates this at once through its own toggle event.
const openCards = new Set();
/** Whether this project has a loop or a rule: the Loops pane then keeps a today line, even before anything ran. */
let hasLoopsHere = false;

/**
 * A loop row's Stop this run, kept across the 8-second redraw the way openCards is: the confirm a
 * person opened (confirming: run id to loop id), a stop on its way (stopping: run id to its loop and
 * when it was sent), and what became of one (stopNote: loop id to the line). Nothing here is typed,
 * so closing the confirm by any means loses nothing.
 */
const confirming = new Map();
const stopping = new Map();
const stopNote = new Map();
/** A suggestion's answer, by loop id, until the next draw shows the loop as it is now. */
const tuneNote = new Map();
/** The answer to a wake line's ✕, by loop id, until the next draw. */
const wakeNote = new Map();
/** The answer to a card's Pause or Resume, by loop id, until the next draw. */
const stateNote = new Map();
/** How long a stop may take before the row says so instead of claiming it. */
const STOP_SLOW_MS = 8000;
// A click anywhere outside a loop row closes an open confirm, sending nothing. The row's own buttons
// and the confirm keep their clicks to themselves, so this hears only the rest of the page.
document.addEventListener("click", (e) => {
  if (!confirming.size || (e && e.target && e.target.closest && e.target.closest(".loopx"))) return;
  confirming.clear();
  renderSidebar();
});

function rowButton(label, primary, onclick, act) {
  const b = inboxButton(label, act, primary);
  b.onclick = (e) => {
    // The row sits in the card's summary: a click on its buttons is not a click on the card.
    e.preventDefault(); e.stopPropagation();
    onclick();
  };
  return b;
}

/** Ask the snapshot again every second while a stop is on its way, for at most STOP_SLOW_MS and one second more. */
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
  renderSidebar();
  const r = await inboxPost("/loops/stop", { runId });
  if (r.status === 200 && r.body && r.body.ok) followStop(runId);
  else {
    stopping.delete(runId);
    stopNote.set(j.id, r.body && r.body.finished ? "It finished before the stop reached it." : "Could not stop it: " + str(r.body && r.body.error || "no answer"));
  }
  renderSidebar();
}

/** What the tune answer means for the note under the loop: the kept or moved schedule, a changed suggestion, or the refusal. */
function tuneNoteText(r, choice) {
  if (r.status === 200) return choice === "keep" ? "Kept as it is." : str(r.body.line) + (r.body.nextAt ? " · next " + clock(r.body.nextAt) : r.body.due ? " · next run now" : "");
  if (r.status === 409) return "The suggestion changed; here is the loop as it is now.";
  return "Could not do that: " + str(r.body && r.body.error || "no answer");
}

async function sendTune(j, choice) {
  const key = j.suggestion && j.suggestion.key;
  if (!key) return;
  const r = await inboxPost("/loops/tune", { jobId: j.id, key, choice });
  tuneNote.set(j.id, tuneNoteText(r, choice));
  refresh().catch(() => {});
}

/** A wake line's ✕: what `/cron set <loop> --wake -` does, the follow-up and the quiet the loop set go. */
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

/** A rule row's Pause or Resume: the same note and redraw a loop's state change gets. */
async function sendRuleState(ruleId, enabled) {
  const r = await inboxPost("/rules/state", { ruleId, enabled });
  stateNote.set("rule:" + ruleId, r.status === 200 ? (r.body.line === "already on" || r.body.line === "already paused" ? str(r.body.line) : enabled ? "Resumed." : "Paused.") : "Could not do that: " + str(r.body && r.body.error || "no answer"));
  refresh().catch(() => {});
}

/**
 * A loop's gate line (design 6.7): the command whole, as the server sent it (`gateShown`: what runs),
 * and when its output last changed, in this browser's time. Not cut: a cut would hide what follows it.
 */
function gateWords(g) {
  if (typeof g.failing === "string") return "Gate failing: " + str(g.failing) + "; it runs without the gate until it works";
  const command = str(g.command);
  // In the page's one format (clock): a change on another day says which day.
  const when = typeof g.since === "string" ? clock(g.since) : "";
  const changed = when ? " · last changed " + when : "";
  return "No model call while `" + command + "` says the same" + changed;
}

/** One line of what a loop set for itself (design 6.6), with its ✕. */
function wakeLine(text, j) {
  const line = document.createElement("span");
  line.className = "runline";
  const x = rowButton("✕", false, () => sendWake(j).catch(() => {}), "wake-clear");
  x.title = "Remove what the loop set";
  x.setAttribute("aria-label", "Remove what the loop set");
  line.append(textEl("span", "", text), x);
  return line;
}

/** The row under a loop's name: running with Stop this run and its confirm, the signal, one suggestion. */
// A loop row's running state: the running line with its stop button, and the confirm box while one is asked.
function drawRunState(slot, j, run, waiting) {
  const line = document.createElement("span");
  line.className = "runline";
  line.append(textEl("span", "", "running " + ago(run.since)));
  const sent = stopping.get(run.runId);
  if (sent) line.append(textEl("span", "", Date.now() - sent.at > STOP_SLOW_MS ? "· stopping is taking longer than usual" : "· stopping…"));
  else if (!confirming.has(run.runId)) line.append(rowButton("Stop this run", false, () => { confirming.set(run.runId, j.id); stopNote.delete(j.id); renderSidebar(); }, "stop"));
  slot.append(line);
  if (confirming.has(run.runId)) {
    const name = str(j.name || j.id);
    const box = document.createElement("span");
    box.className = "confirm";
    const next = waiting ? "The waiting run stays in the queue." :
      str(j.schedule).startsWith("once") ? "It will not run again by itself." : "The next run happens on schedule.";
    box.append(textEl("span", "", "Stop this run of " + name + "? Its notes are not updated. " + next));
    const acts = document.createElement("span");
    acts.className = "acts";
    acts.append(rowButton("Stop it", true, () => sendStop(j, run.runId).catch(() => {}), "stop-confirm"), rowButton("Keep running", false, () => { confirming.delete(run.runId); renderSidebar(); }, "stop-cancel"));
    box.append(acts);
    box.onclick = (e) => { e.preventDefault(); e.stopPropagation(); };
    slot.append(box);
  }
}

// A loop row's stop outcome note, dismissed by its OK.
function drawStopNote(slot, j) {
  const note = stopNote.get(j.id);
  if (!note) return;
  const done = document.createElement("span");
  done.className = "confirm";
  done.append(textEl("span", "", note), rowButton("OK", false, () => { stopNote.delete(j.id); renderSidebar(); }, "ok"));
  done.onclick = (e) => { e.preventDefault(); e.stopPropagation(); };
  slot.append(done);
}

// What the loop set for itself with wake_me, its quiet, and its gate (design 6.7): no model call
// while its command says the same, or why it is failing.
function drawWakeLines(slot, j) {
  if (j.wake && typeof j.wake.at === "string") slot.append(wakeLine("next wake " + clock(j.wake.at) + ', asked by the loop: "' + str(j.wake.note) + '"', j));
  if (j.quiet && typeof j.quiet.until === "string") slot.append(wakeLine("quiet until " + clock(j.quiet.until) + ', asked by the loop: "' + str(j.quiet.why) + '"', j));
  if (j.gate && typeof j.gate.command === "string") slot.append(textEl("span", "runline", gateWords(j.gate)));
}

// A loop row's signal counts of the month, in words; counting findings, the line leads to them (#442).
function drawSignalCounts(slot, j) {
  const g = j.signal;
  // Only what is not zero: a row with nothing to say about its month says nothing.
  const said = g ? [
    num(g.findings30d) ? plural(num(g.findings30d), "finding") + " in 30 days" : "",
    num(g.claimed30d) ? num(g.claimed30d) + " claimed" : "",
    num(g.dismissed30d) ? num(g.dismissed30d) + " dismissed" : "",
    // A failing loop's empty runs are its errors, which the red line already says.
    // Said in words, not as the terminal's `quiet ×N` mark, which a page reader cannot look up (#459).
    num(g.quietStreak) >= 3 && !j.lastError ? "no findings in the last " + num(g.quietStreak) + " runs" : "",
  ].filter(Boolean).join(" · ") : "";
  if (said && g && num(g.findings30d)) {
    const link = textEl("button", "signal count", said);
    link.type = "button";
    link.onclick = (e) => { e.preventDefault(); e.stopPropagation(); showLoopFindings(j); };
    slot.append(link);
  } else if (said) slot.append(textEl("span", "signal", said));
}

// A loop row's tuning: the note of one applied, or the suggestion's apply/keep pair.
function drawTuneSuggestion(slot, j) {
  const told = tuneNote.get(j.id);
  if (told) slot.append(textEl("span", "signal note", told));
  else if (j.suggestion && j.suggestion.key) {
    const acts = document.createElement("span");
    acts.className = "acts suggest";
    acts.append(rowButton(str(j.suggestion.label), false, () => sendTune(j, "apply").catch(() => {}), "tune"), rowButton("Keep", false, () => sendTune(j, "keep").catch(() => {}), "keep"));
    slot.append(acts);
  }
}

// A confirm or a stop still open for a run that is no longer the one running: the run ended, and
// the row says how — the stop that landed, or the end that came first.
function closeFinishedRuns(j, run) {
  for (const [runId, jobId] of confirming) if (jobId === j.id && (!run || run.runId !== runId)) { confirming.delete(runId); stopNote.set(j.id, "This run has finished."); }
  for (const [runId, sent] of stopping) if (sent.jobId === j.id && (!run || run.runId !== runId)) { stopping.delete(runId); stopNote.set(j.id, j.lastEnd && j.lastEnd.runId === runId && j.lastEnd.stoppedBy === "person" ? "Stopped by you." : "The run ended."); }
}

function waitingForJob(queue, jobId) {
  return jobId && queue?.items?.find((item) => item.jobId === jobId && item.state === "queued");
}

function drawLoopRow(slot, j, waiting) {
  const run = j.run && typeof j.run.runId === "string" ? j.run : undefined;
  closeFinishedRuns(j, run);
  if (run) drawRunState(slot, j, run, waiting);
  drawStopNote(slot, j);
  drawWakeLines(slot, j);
  const woke = wakeNote.get(j.id);
  if (woke) slot.append(textEl("span", "signal note", woke));
  const changed = stateNote.get(j.id);
  if (changed && !(changed === "Running…" && waiting)) slot.append(textEl("span", "signal note", changed));
  drawSignalCounts(slot, j);
  drawTuneSuggestion(slot, j);
}

/** A loop's running and next run, each only when there is one; nothing at all when neither is. The Loops pane's today line gives the state and spend for the day. */
function runsLine(j) {
  const said = [j.running && !j.run ? "running" : "", j.next ? "next " + safeText(clock(j.next)) : ""].filter(Boolean).join(" · ");
  return said ? '<span class="m">' + said + "</span>" : "";
}

/** The sidebar's rows: the project notice when it is another's, every job and rule card, and the machine-wide notices. */
function sidebarRowsHtml(r, a) {
  let html = r.own ? ""
    : '<div class="notice" data-scope>' + esc(projectName(r.cwd)) + " · not this conversation's project</div>";
  for (const j of a.jobs) {
    const waiting = waitingForJob(r.runQueue, j.id);
    const deferred = /^deferred: \d+ sub-agent/.test(j.lastError || "");
    html += jobCard(waiting && deferred ? { ...j, lastError: "" } : j);
  }
  for (const rule of a.rules) html += ruleCard(rule);
  // The store is machine-wide and this list is not: without these lines, a job made in another
  // directory is indistinguishable from a job that is gone. Counted and labelled apart, because
  // /cron counts jobs and /triggers counts rules: one number covering both agrees with neither.
  // The project picker above the list chooses which project these rows are.
  const jobsAway = num(a.elsewhere?.jobs);
  const rulesAway = num(a.elsewhere?.rules);
  if (jobsAway) html += '<div class="notice">+ ' + plural(jobsAway, "loop") + " in other projects</div>";
  if (rulesAway) html += '<div class="notice">+ ' + plural(rulesAway, "rule") + " in other projects</div>";
  const check = r.lastPoll || a.lastCheck;
  if (check) html += '<div class="notice">last check: ' + safeText(check.state || "") + " · " + esc(clock(check.at)) + "</div>";
  return html;
}

/** What the sidebar does after its rows are drawn: the empty project's shape, the per-row slots and the open state. */
function afterSidebarDraw(box, r, a) {
  // A project with no loop and no rule: the one thing to do here is make one, not read counters.
  const none = !a.jobs.length && !a.rules.length;
  // The runtime is this conversation's pi: under another project's loops it would read as theirs.
  $("runtimeBox").hidden = none || !r.own;
  // The activity answer counts loop runs and rule results, not conversation jobs.
  hasLoopsHere = a.jobs.some((j) => j.stateful) || a.rules.length > 0;
  drawFailingNote(a.jobs);
  drawStrip();
  // With none, the Loops rail, its rail button and the phone's Loops tab take no room (#434): the
  // list's + Watch for… and the starters are where a loop is made. A goal is something the rail
  // is for, loop or no loop: its box lives in the rail, so a goal keeps it. The goal rides the
  // state answer, the loops this one, and either can land first — so the empty decision waits
  // for the state answer the way it already waited for this one.
  const queueVisible = r.runQueueUnavailable || r.runQueue?.active || r.runQueue?.queued || r.runQueue?.paused;
  const empty = none && !state.goal && !queueVisible;
  if (!empty || stateSeen) document.body.dataset.loops = empty ? "none" : "some";
  loopCounts = { loops: a.jobs.length, rules: a.rules.length };
  drawLoopsSummary();
  if (empty && stateSeen && document.body.dataset.pane === "loops") showPane("inbox");
  fillSidebarSlots(box, a, r.runQueue);
  box.querySelectorAll("details[data-key]").forEach((d) => {
    if (openCards.has(d.dataset.key)) d.open = true;
    // The toggle event does not bubble, so it is heard per card, not once on the box: a card
    // closed by hand between draws stays closed when the next draw runs.
    d.addEventListener("toggle", () => {
      if (d.open) openCards.add(d.dataset.key); else openCards.delete(d.dataset.key);
    });
  });
}

function collapsedTicks(count) {
  return num(count) + (count === 1 ? " tick collapsed" : " ticks collapsed");
}

function drawWaitingPosition(slot, waiting, requestedRunId) {
  if (!waiting) return;
  const count = waiting.collapsedCount ? " · " + collapsedTicks(waiting.collapsedCount) : "";
  const here = requestedRunId && requestedRunId === waiting.runId;
  const position = "queued · position " + num(waiting.position) + count;
  const message = here ? "Already " + position + ". One result in Chat." : position;
  slot.append(textEl("span", "signal", message));
}

/** The rows' slots: each loop's Stop this run, worth and suggestion, each rule's look line, as text. */
function fillSidebarSlots(box, a, queue) {
  const slots = [...box.querySelectorAll("[data-loopx]")];
  for (const j of a.jobs) {
    const slot = slots.find((el) => el.dataset.loopx === str(j.id));
    if (!slot) continue;
    const waiting = waitingForJob(queue, j.id);
    drawLoopRow(slot, j, waiting);
    drawWaitingPosition(slot, waiting, j.requestedRunId);
  }
  const looks = [...box.querySelectorAll("[data-rulelook]")];
  for (const r of a.rules) {
    const slot = r.look && looks.find((el) => el.dataset.rulelook === str(r.id));
    if (slot) slot.textContent = plain("waits for " + str(r.waitsFor) + " · " + (r.nextLookAt && clock(r.nextLookAt) ? "next look " + clock(r.nextLookAt) + " · " : "") + str(r.look));
  }
}

/** One loop or job's card in the sidebar: its verb follows its state, its peek only when it has no name. */
function jobCard(j) {
  // An unnamed loop is told apart by its prompt: a two-line peek in the summary, the whole of it
  // in the body, rather than once and cut. A named loop's name says what it is, so no peek.
  const prompt = safeText(j.prompt);
  const named = typeof j.name === "string" && j.name !== "";
  const fired = [j.fired ? "last fired " + safeText(clock(j.fired)) : "", j.collapsed ? "skipped overlaps " + num(j.collapsed) : ""].filter(Boolean).join(" · ");
  // The row's one verb follows the loop's state (#443): run when it is on; Resume when a person
  // turned it off, with Run once second in the body; Answer for a proposal, which goes to its card (#465).
  const proposed = !j.enabled && !!(j.proposed || proposedKeys.has("schedule:" + str(j.id)));
  const off = down ? " disabled" : "";
  return '<details class="card job' + (j.enabled ? "" : " off") + '" data-key="job:' + safeText(j.id) + '">' +
    jobCardSummary(j, prompt, named, proposed, off) +
    jobCardBody(j, prompt, fired, proposed, off) +
    "</div></details>";
}

/** The verb of a job's card follows its state (#443): run when it is on; Resume when a person turned it off; Answer for a proposal, which goes to its card (#465). */
function jobVerb(j, proposed, off) {
  return j.enabled ? '<button data-run="' + safeText(j.id) + '"' + off + ">Run</button>"
    : proposed ? '<button data-answer="schedule:' + safeText(j.id) + '">Answer</button>'
    : '<button data-state="' + safeText(j.id) + '" data-on="1"' + off + ">Resume</button>";
}

/** The card's summary: its name, state and verb, the unnamed loop's peek, and the hints that hide once it is open. */
function jobCardSummary(j, prompt, named, proposed, off) {
  return '<summary><span class="t"><span class="nm"><b>' + safeText(j.label || j.name || j.id) + "</b>" +
    '<span class="m">' + safeText(j.schedule) + (j.stateful ? "" : " · in its conversation") + (j.enabled ? "" : proposed ? " · proposed" : " · disabled") +
    // Decided by the server, with the rule /cron and the Background view use (src/job-health.ts).
    (num(j.failing) ? ' · <span class="bad">failing ×' + num(j.failing) + "</span>" : "") + "</span></span>" +
    jobVerb(j, proposed, off) + "</span>" +
    (named ? "" : '<span class="m peek">' + prompt + "</span>") +
    // A run pi-loops holds has its own line, with Stop this run, under the card's name.
    runsLine(j) +
    // A one-line hint so a job that is failing says so before it is opened; the whole error is in
    // the body. It is a .peek like the prompt, hidden once the card is open.
    (j.lastError ? '<span class="m peek failing">' + safeText(j.lastError) + "</span>" : "") +
    (j.asleep ? '<span class="m dim">' + safeText(j.asleep) + "</span>" : "") +
    // Stop this run, the loop's worth and its one suggestion: drawn into this slot with textContent
    // after the panel is assigned (drawLoopRow), so nothing in them is markup.
    '<span class="m loopx" data-loopx="' + safeText(j.id) + '"></span>' +
    "</summary>";
}

/** The card's body: the whole prompt, copy, the second verb, the whole error, and where deleting the loop lives. */
function jobCardBody(j, prompt, fired, proposed, off) {
  return '<div class="body">' +
    '<pre class="full">' + prompt + "</pre>" +
    '<button class="copy" data-copy="' + safeText(j.id) + '">Copy</button>' +
    (j.enabled ? '<button data-state="' + safeText(j.id) + '" data-on="0"' + off + ">Pause</button>" : proposed ? "" : '<button data-run="' + safeText(j.id) + '"' + off + ">Run once</button>") +
    (fired ? '<div class="m">' + fired + "</div>" : "") +
    // A job belonging to a hostname this machine no longer has: it is listed, because it exists,
    // and it says why nothing is happening rather than leaving you to find out from the silence.
    (j.lastError ? '<div class="m bad">' + safeText(j.lastError) + "</div>" : "") +
    // The web deletes nothing, and nothing said so: Pause read as the only stop-like verb, and a
    // watch you wanted gone had no discoverable way out. The answer is the starter cards' pattern
    // when a terminal holds the conversation — the one command, with this loop's own name in it,
    // at the point of need: the open card is where more management would be.
    '<div class="m">Delete it from your terminal: /cron remove ' + safeText(str(j.name || j.id)) + "</div>";
}

/** One rule's card in the sidebar: the condition is its name, cut in the title and whole in the body. */
function ruleCard(r) {
  const when = str(r.condition);
  const cut = clipChars(when, 80);
  const id = safeText(r.id);
  const off = down ? " disabled" : "";
  const ruleProposed = !r.enabled && !!(r.proposed || proposedKeys.has("rule:" + str(r.id)));
  // The verb follows the state exactly as a loop's does (#443): Answer for a proposal; otherwise
  // the one management a rule has — Pause or Resume, as /triggers disable|enable — since the web
  // deletes nothing. Without it a rule made here could not even be turned off here.
  const verb = ruleProposed ? '<button data-answer="rule:' + id + '">Answer</button>'
    : r.enabled ? '<button data-rulestate="' + id + '" data-on="0"' + off + ">Pause</button>"
    : '<button data-rulestate="' + id + '" data-on="1"' + off + ">Resume</button>";
  const note = stateNote.get("rule:" + str(r.id));
  return '<details class="card rule' + (r.enabled ? "" : " off") + '" data-key="rule:' + id + '">' +
    '<summary><span class="t"><span class="nm"><b>' + safeText(cut) + '</b><span class="m">' + (r.enabled ? "" : ruleProposed ? "proposed · " : "disabled · ") + (r.fireOnce ? "once" : "repeat") + "</span></span>" +
    verb + "</span>" +
    (r.look ? '<span class="m looks" data-rulelook="' + id + '"></span>' : "") +
    // In the summary, as a loop's note is in its row: the press keeps the card closed.
    (note ? '<span class="m note">' + safeText(note) + "</span>" : "") +
    "</summary>" +
    '<div class="body">' +
    (cut !== when ? '<pre class="full">when ' + safeText(when) + "</pre>" : "") +
    '<pre class="full">→ ' + safeText(r.action) + "</pre>" +
    "</div></details>";
}

/** The cards' buttons: run, answer, pause/resume and copy, wired after each redraw. */
function wireSidebarCards(box, rail) {
  box.querySelectorAll("[data-run]").forEach((b) => (b.onclick = async (e) => {
    // A click anywhere in a summary toggles the card; the run button is a summary's own button,
    // not a way to open the prompt.
    e.preventDefault(); e.stopPropagation();
    // Answered where it landed, as a pause is: nothing for the seconds until the next poll was a
    // dead window and a double-click bait. The word is the one the terminal has for the same ask.
    if (b.disabled) return;
    const waiting = waitingForJob(rail.runQueue, b.dataset.run);
    const job = rail.automation.jobs.find((j) => j.id === b.dataset.run);
    // The card already confirms this request. Refresh the position without another chat notice.
    if (waiting && job?.requestedRunId === waiting.runId) return refreshRail().catch(() => {});
    b.disabled = true;
    const r = await api("/trigger/immediate", { id: b.dataset.run });
    b.disabled = false;
    stateNote.set(b.dataset.run, r.success ? "Running…" : "Could not do that: " + str(r.error || "no answer"));
    refresh().catch(() => {});
  }));
  box.querySelectorAll("[data-answer]").forEach((b) => (b.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    showProposal(b.dataset.answer);
  }));
  box.querySelectorAll("[data-state]").forEach((b) => (b.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    sendState({ id: b.dataset.state }, b.dataset.on === "1").catch(() => {});
  }));
  box.querySelectorAll("[data-rulestate]").forEach((b) => (b.onclick = (e) => {
    e.preventDefault(); e.stopPropagation();
    sendRuleState(b.dataset.rulestate, b.dataset.on === "1").catch(() => {});
  }));
  box.querySelectorAll("[data-copy]").forEach((b) => {
    const card = b.closest?.("details[data-key]");
    b.type = "button";
    // Reads the prompt back from the DOM rather than holding a second copy in JS, the way the
    // feed's tool rows do, so the two can never fall out of step.
    copyOnClick(b, () => card?.querySelector?.("pre.full")?.textContent ?? "");
  });
}

function renderSidebar() {
  const r = railState();
  const box = $("auto");
  const a = r ? r.automation : {};
  if (!r) {
    // No answer for the project shown yet: drawing the last project's rows would put them under another name.
    box.innerHTML = "";
    box.setAttribute("aria-busy", "true");
    // Whose runtime it would be is not known until the answer says whether the project is the conversation's.
    $("runtimeBox").hidden = true;
    hasLoopsHere = false;
    drawAutomationQueue(undefined, false);
  }
  else if (!a.installed) { box.innerHTML = '<div class="notice">pi-loops not found in ' + safeText(a.dir || "") + "</div>"; drawAutomationQueue(undefined, false); }
  else {
    let html = sidebarRowsHtml(r, a);
    // The open state survives the redraw by being read out before the panel is rebuilt and put back
    // after: the cards themselves are new elements each time, so the flag has to live in this set.
    box.querySelectorAll("details[data-key]").forEach((d) => {
      if (d.open) openCards.add(d.dataset.key); else openCards.delete(d.dataset.key);
    });
    // The focus in a card survives the same rebuild: the element it is on is new, so it is found
    // again — a button by the data attribute that names its loop, a summary by its card's key.
    // Without this the eight-second poll takes the keyboard off the card a person is working in.
    const focused = (() => {
      const at = document.activeElement;
      if (!at) return null;
      for (const key of ["run", "answer", "state", "rulestate", "copy"]) {
        const value = at.dataset?.[key];
        if (value) return { key, value };
      }
      const card = at.tagName === "SUMMARY" ? at.closest?.("details[data-key]") : null;
      return card ? { summaryOf: card.dataset.key } : null;
    })();
    box.innerHTML = html;
    afterSidebarDraw(box, r, a);
    wireSidebarCards(box, r);
    if (focused) {
      const el = focused.key
        ? [...box.querySelectorAll("[data-" + focused.key + "]")].find((b) => b.dataset?.[focused.key] === focused.value)
        : [...box.querySelectorAll("details[data-key]")].find((d) => d.dataset.key === focused.summaryOf)?.querySelector?.("summary");
      el?.focus?.({ preventScroll: true });
    }
    drawAutomationQueue(r.runQueue, r.runQueueUnavailable === true);
  }
  if (r) {
    box.removeAttribute("aria-busy");
    renderRuntime(r.runtime);
  }
  renderGoal(state.goal);
}

const queueActions = new Map();

function queueDuration(item) {
  const at = Date.parse(item.startedAt || item.createdAt);
  if (!Number.isFinite(at)) return "";
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
  return Math.floor(seconds / 3600) + "h " + Math.floor(seconds / 60) % 60 + "m";
}

async function changeAutomation(item, stop) {
  const runId = item.runId;
  queueActions.set(runId, stop ? "Stopping…" : "Cancelling…");
  renderSidebar();
  const result = stop
    ? await inboxPost("/loops/stop", { runId })
    : await inboxPost("/run-queue/cancel", { runId });
  if (!result.body?.ok) {
    const error = result.body?.finished ? "This run already finished." : result.body?.error;
    queueActions.set(runId, str(error || "Could not reach pi-loops. Try again."));
  }
  await refreshRail();
  renderSidebar();
}

function automationButton(item, label, act, onClick) {
  const button = rowButton(label, false, onClick, act);
  button.dataset.queueId = str(item.runId);
  button.setAttribute("aria-label", label + " · " + plain(str(item.label)) + " · " + str(item.runId).slice(0, 12));
  return button;
}

function queueStopConfirm(row, item, queue) {
  const next = waitingForJob(queue, item.jobId) ? " The waiting run stays in the queue." : "";
  row.append(textEl("span", "aq-meta", "Stop this run?" + next),
    automationButton(item, "Stop it", "aq-confirm", () => changeAutomation(item, true)),
    automationButton(item, "Keep running", "aq-keep", () => {
      queueActions.delete(item.runId);
      renderSidebar();
    }));
}

function queueControls(row, item, queue) {
  const action = queueActions.get(item.runId);
  if (action === "confirm") return queueStopConfirm(row, item, queue);
  if (action) row.append(textEl("span", "aq-meta", action));
  if (action === "Stopping…" || action === "Cancelling…") return;
  if (item.state === "queued" && item.cancellable) {
    row.append(automationButton(item, "Cancel", "aq-cancel", () => changeAutomation(item, false)));
  } else if (item.state === "running" && item.stoppable) {
    row.append(automationButton(item, "Stop this run", "aq-stop", () => {
      queueActions.set(item.runId, "confirm");
      renderSidebar();
    }));
  } else {
    const hint = item.state === "queued" ? "Manage this answer in the Inbox" :
      item.kind === "checker" ? "Pause with /goal pause" : "Stop in its conversation";
    row.append(textEl("span", "aq-meta", hint));
  }
}

function automationWaitReason(item, queue) {
  if (item.jobId && queue.items.some((run) => run.jobId === item.jobId && run.state === "running")) {
    return "Waiting for the current run of this job to finish";
  }
  return queue.active >= queue.limit ? "Waiting for another run" : "Waiting to start";
}

function automationQueueRow(item, queue) {
  const row = document.createElement("div");
  row.className = "aq-row";
  const running = item.state === "running";
  const state = running ? "Running" : "Waiting #" + num(item.position);
  const meta = [state, str(item.kind), queueDuration(item), str(item.runId).slice(0, 12)];
  if (item.collapsedCount) meta.push(collapsedTicks(item.collapsedCount));
  row.append(textEl("strong", "aq-label", str(item.label || item.runId)),
    textEl("span", "aq-meta", meta.filter(Boolean).join(" · ")));
  if (item.recovered) row.append(textEl("span", "aq-meta", "Recovered after pi-loops restarted"));
  if (!running && !queue.paused) {
    row.append(textEl("span", "aq-meta", automationWaitReason(item, queue)));
  }
  queueControls(row, item, queue);
  return row;
}

function drawAutomationQueue(queue, unavailable) {
  const box = $("automationQueue");
  const focus = document.activeElement?.dataset?.queueId;
  const open = box.querySelector("details")?.open ?? false;
  box.innerHTML = "";
  box.hidden = !unavailable && !queue;
  if (box.hidden) return;
  if (unavailable) {
    box.append(textEl("h3", "", "Automation queue"),
      textEl("div", "notice", "Automation queue unavailable · automation dispatch is paused"));
    return;
  }
  const items = Array.isArray(queue.items) ? queue.items : [];
  for (const id of queueActions.keys()) if (!items.some((item) => item.runId === id)) queueActions.delete(id);
  const count = "Running " + num(queue.active) + " · Waiting " + num(queue.queued);
  const details = document.createElement("details");
  details.open = open;
  const summary = textEl("summary", "", "Automation queue");
  summary.dataset.queueId = "summary";
  summary.append(textEl("span", "aq-summary", count + (queue.paused ? " · dispatch paused" : "")));
  details.append(summary);
  for (const item of items) details.append(automationQueueRow(item, queue));
  if (!items.length) details.append(textEl("span", "aq-meta", "No automation runs are waiting."));
  box.append(details);
  if (focus) {
    const next = [...box.querySelectorAll("button")].find((button) => button.dataset.queueId === focus);
    (next || summary).focus({ preventScroll: true });
  }
}

/**
 * A goal's state, in the two places it is read. The rail's box keeps the detail — the condition,
 * the status, what the evaluator last said. The bar above the composer keeps the state present in
 * the conversation it holds: a `[goal] …` notice is a row of the feed and scrolls away with it,
 * and on a phone the rail is another tab, so without the bar a goal waiting on you asks nothing
 * where you would answer it. The bar is read-only: what it says is what to do, and a waiting
 * goal's answer is the message typed right below it. `/goal resume` typed here is queued behind a
 * busy turn like any slash command, so no button pretends it would act at once.
 */
function renderGoal(goal) {
  const box = $("goalBox");
  const el = $("goal");
  const bar = $("goalbar");
  box.hidden = !goal;
  if (!goal) {
    el.textContent = "";
    bar.hidden = true;
    bar.textContent = "";
    return;
  }
  const condition = plain(clipChars(goal.condition || "", 200));
  const status = typeof goal.status === "string" ? goal.status : "";
  const iterations = Number.isInteger(goal.iterations) ? goal.iterations : 0;
  const reason = goal.lastReason ? plain(clipChars(goal.lastReason, 400)) : "";
  el.innerHTML = "";
  for (const line of [condition, status + " (" + iterations + "/" + goal.maxContinuations + ")", ...(reason ? ["evaluator: " + reason] : [])]) {
    const div = document.createElement("div");
    div.textContent = line;
    el.append(div);
  }
  drawGoalBar(bar, condition, goalSentence(status, iterations, reason, goal.maxContinuations));
}

/** The bar's sentence for one status, in the terminal's words; undefined for one that asks nothing. */
function goalSentence(status, iterations, reason, budget) {
  if (status === "pursuing") return "pursuing (" + iterations + "/" + budget + ")" + goalTail(reason);
  if (status === "waiting") return goalWaitingSentence(reason);
  if (status === "paused") return "paused" + goalTail(reason) + goalResumeHint(reason);
  // The limit's own reason never reaches the bar — it is the pause action's, said in the
  // conversation — so the way back is the bar's to say, as it is for a pause. The one state that
  // ends the goal's work without a yes is the one state that cannot strand a person.
  if (status === "budget_limited") return "budget limited" + goalTail(reason) + goalResumeHint(reason);
  return undefined;
}

/** ` — <reason>` when there is one, nothing when there is not. */
function goalTail(reason) {
  return reason ? " — " + reason : "";
}

/** The terminal's line (src/goal.ts goalWaitingLine): a question keeps its own mark, no "?." */
function goalWaitingSentence(reason) {
  if (!reason) return "waits on you. Answer here and the goal goes on.";
  const said = reason + (/[.?!…]$/.test(reason) ? "" : ".");
  return "waits on you — " + said + " Answer here and the goal goes on.";
}

/** The way back, unless the reason already names it (the continuation limit's does). */
function goalResumeHint(reason) {
  return /\/goal resume/.test(reason) ? "" : " — /goal resume to continue";
}

/** The sentence above the composer, or none: achieved is said in the conversation it ended in. */
function drawGoalBar(bar, condition, sentence) {
  if (!sentence) {
    bar.hidden = true;
    bar.textContent = "";
    return;
  }
  bar.hidden = false;
  bar.innerHTML = "";
  const head = document.createElement("b");
  head.textContent = "Goal: ";
  bar.append(head, spanOf("", condition + " — " + sentence));
}

// What only the pi process knows: which servers connected, what they exposed, whether pi-loops runs.
// pi-loops writes it as a pi_loops_snapshot entry; nothing here is guessed from config files.
/**
 * A count on its own answers "how many" and nothing else — and the question a person actually has
 * is which ones. Any number rendered through this can be clicked for the list behind it.
 */
const detailLists = new Map();
let detailSeq = 0;

/**
 * Put a list behind a number and give back the key that opens it, or nothing when there is no list.
 *
 * Both the inline counts and the tiles need this, and both used to mint their own key: two copies of
 * one convention, which is how the two of them could have disagreed about it.
 */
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

/** A row of figures rather than a sentence: the number is what is being read. */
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
    // An MCP server's name and a tool's name are whatever that server said they were.
    line.textContent = plain(item);
    body.append(line);
  }
  $("detail").showModal();
}

/**
 * Thirty-three lines of provider-slash-id is a list, not a picker. Grouped by provider, named the
 * a person would name them, and annotated with the two things that decide the choice: how much
 * context there is and whether it can look at a picture.
 */
function drawModels(catalog, current) {
  const picker = $("model");
  const key = catalog.length + "|" + (current ?? "");
  if (picker.dataset.n === key) return; // unchanged; do not disturb a menu somebody has open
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

  // The model in use, when the catalog does not have it.
  //
  // pi lists only providers you have credentials for, and a session can be running on one you do
  // not: --model deepseek resolving to a gateway that will not authenticate leaves the session on
  // that model with nothing in the catalog to match it. The picker then had no option to select and
  // showed nothing at all — a blank control, while the Session panel named the model. Say which one
  // it is and why it is not in the list below.
  if (current && !known.has(String(current))) {
    const g = document.createElement("optgroup");
    g.label = String(current).split("/")[0];
    g.append(new Option(String(current) + " (not in the catalog)", String(current)));
    picker.append(g);
  }

  // What you have chosen before, most recent first — this browser only, and only ones still
  // offered. pi already filters the catalog to providers you have configured, so everything here
  // is usable; this is about the difference between usable and used.
  const recent = remembered("models", "").split(",").filter(Boolean);
  const mine = recent.map((k) => known.get(k)).filter(Boolean).slice(0, 5);
  if (mine.length) {
    const g = document.createElement("optgroup");
    g.label = "recent";
    for (const m of mine) g.append(new Option(label(m), spec(m)));
    picker.append(g);
  }

  // Then the provider whose model is in use, then the rest as pi listed them.
  const currentProvider = current ? String(current).split("/")[0] : undefined;
  const order = [...byProvider.keys()].sort((a, b) => (a === currentProvider ? -1 : b === currentProvider ? 1 : 0));
  for (const provider of order) {
    const g = document.createElement("optgroup");
    g.label = provider;
    for (const m of byProvider.get(provider)) g.append(new Option(label(m), spec(m)));
    picker.append(g);
  }
}

/** Only the levels this model has. A level pi maps to null is a level that does nothing. */
function drawThinking(levels, current) {
  const picker = $("thinking");
  const list = (levels && levels.length ? levels : ["off", "minimal", "low", "medium", "high", "xhigh", "max"]).map(String);
  if (picker.dataset.levels !== list.join(",")) {
    picker.dataset.levels = list.join(",");
    picker.innerHTML = "";
    // The shown text names the setting: in ⋯, and on a phone with no tooltip, "off" alone says nothing (#441).
    for (const l of list) picker.append(new Option("Thinking: " + l, l));
  }
  if (current) picker.value = current;
}

function renderRuntime(rt) {
  const box = $("runtime");
  // The panel is redrawn every few seconds; without this the lists behind it accumulate for as long
  // as the tab is open.
  detailLists.clear();
  if (!rt) { box.textContent = "no snapshot yet"; return; }
  const dot = (state) => '<span class="dot ' + (state === "connected" ? "up" : state === "disabled" || state === "idle" ? "idle" : "down") + '"></span>';
  let html = "";
  for (const m of rt.mcp || []) {
    // An MCP server's name, its state and its last error are all that server's own words.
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
  // The lists are rebuilt with the panel, so the handler is attached to the panel, not the buttons.
  box.onclick = (e) => {
    // The tiles have a <b> and a <span> filling them, so the click target is usually one of those
    // and not the button carrying the key. Ask upwards.
    const key = e.target?.closest?.("[data-detail]")?.dataset?.detail ?? e.target?.dataset?.detail;
    if (key) showDetail(key);
  };
}

/** pi-loops stopped answering, or answers again: every button that posts to it is drawn again, off or on. */
function setDown(now) {
  if (down === now) return;
  down = now;
  setStatus();
  drawFrame(state);
  // The line takes room from the conversation: its end stays in view.
  if (atBottom) feed.scrollTop = feed.scrollHeight;
  drawInbox();
  drawStarters();
  renderSidebar();
  if (!down) refreshList().catch(() => {});
}

async function refresh() {
  refreshRail().catch(() => {});
  const s = await api("/state");
  // No answer is not a state: what is on the screen stays, and the page asks again on its poll.
  if (s.unreachable) return setDown(true);
  state = s;
  stateSeen = true;
  setDown(false);
  checkStream?.(state);
  checkAge(state);
  cwd = state.cwd || "";
  drawModels(state.modelCatalog || [], state.model?.label);
  if (state.model) $("model").value = state.model.label;
  drawThinking(state.thinkingLevels, state.thinkingLevel);
  // Hidden in the page as served, so a page that is still loading shows no empty pickers.
  $("model").hidden = $("thinking").hidden = false;
  // Whether this model can look at an image is something pi knows and the button was guessing at.
  const currentModel = (state.modelCatalog || []).find((m) => state.model && m.provider + "/" + m.id === state.model.label);
  takesImages = currentModel?.images !== false;
  $("attach").disabled = !takesImages;
  $("attach").title = takesImages ? "Attach images" : (state.model?.id || "this model") + " does not take images";
  busy = state.busy;
  setStatus();
  renderSidebar();
  drawFrame(state);
  markOpenRead();
  // The list rides on this poll rather than a timer of its own: at most every fifteen seconds, and
  // only while the tab is looked at.
  if (document.visibilityState === "visible" && Date.now() - listAt >= LIST_EVERY_MS) refreshList().catch(() => {});
  // The strip, the title and the notifications ride every poll, hidden or not (refreshActivity).
  refreshActivity().catch(() => {});
  api("/stats").then((st) => {
    if (!st || st.error) return;
    const pct = st.contextUsage?.percent;
    const tokens = st.tokens?.total ?? 0;
    const cost = st.cost ?? 0;
    // Nothing real spent yet: no badge, rather than "$0.000 · 0k · ctx 0%".
    const spent = tokens >= 1000 || (tokens > 0 && cost >= 0.0005);
    $("cost").textContent = !spent ? "" : "$" + cost.toFixed(3) + " · " + (tokens < 1000 ? "<1k" : Math.round(tokens / 1000) + "k") + (pct == null ? "" : " · ctx " + Math.round(pct) + "%");
    $("cost").hidden = !$("cost").textContent;
  });
  for (const ask of state.pendingAsks || []) onAsk(ask);
}

/**
 * Which dialogs this page has already put on the screen, so the eight-second poll does not offer the
 * same one again. Cleared by a resync: a reload takes the transcript afresh, and the server's own
 * list of unanswered dialogs is what it hands back.
 */
const asked = new Set();
/**
 * The dialog on the screen right now, if any. There is one dialog element for all of them, and
 * showModal() on one that is already open throws — so the id is held here as well as in the set
 * above, which a resync empties on purpose.
 */
let showingAsk;
/**
 * What a confirmation is about, split from why it was stopped, on the first blank line: what is
 * about to run goes in a box of its own, the reasoning goes under it.
 */
function askParts(text) {
  const cut = text.indexOf("\n\n");
  return { subject: cut === -1 ? text : text.slice(0, cut), why: cut === -1 ? "" : text.slice(cut + 2).trim() };
}

/** The input a select, input or editor ask draws in its field, or null for a confirm. */
function askInput(req, field) {
  if (req.method === "select") {
    // Rows, not a native select: one sized to its longest option overflowed its own dialog (700px
    // in 672px at desktop, 831px in 362px on a phone), the text clipped unreadable and the other
    // choices invisible until the dropdown opened. A row wraps the whole text; the first is the
    // standing answer, as the select's first option was.
    const input = { value: str((req.options || [])[0] ?? "") };
    const box = document.createElement("div");
    box.className = "choices";
    for (const [i, o] of (req.options || []).entries()) {
      const label = document.createElement("label");
      label.className = "choice";
      const radio = document.createElement("input");
      radio.type = "radio";
      radio.name = "askChoice";
      radio.value = str(o);
      radio.checked = i === 0;
      radio.onchange = () => { if (radio.checked) input.value = str(o); };
      label.append(radio, textEl("span", "", str(o)));
      box.append(label);
    }
    field.append(box);
    return input;
  }
  if (req.method === "input" || req.method === "editor") {
    const input = document.createElement("textarea");
    input.style.width = "100%"; input.rows = req.method === "editor" ? 8 : 2; input.value = req.prefill || "";
    field.append(input);
    return input;
  }
  return null;
}

function onAsk(req) {
  if (req.method === "notify") { row("notice", "", req.message); return; }
  if (!["confirm", "select", "input", "editor"].includes(req.method)) return;
  if (asked.has(req.id) || showingAsk) return;
  asked.add(req.id);
  showingAsk = req.id;
  const dlg = $("ask");
  // An extension writes the title, and an extension is code somebody else installed: the same rule
  // the message body has always had applies to the line above it.
  $("askTitle").textContent = plain(req.title || req.method);
  /**
   * A confirmation is only worth anything if you can see what you are confirming. The danger gate
   * sends a message with the command in it and a line saying why it was stopped; run together in
   * one paragraph they read as prose and get waved through. Split on the first blank line: what is
   * about to run goes in a box of its own, the reasoning goes under it.
   */
  const { subject, why } = askParts(String(req.message || ""));
  // No message, no box: the wizard's level question is all in the title, and the body pre still
  // rendered — a bordered empty frame above the choices. Nothing empty earns a frame.
  const body = $("askBody");
  body.textContent = plain(subject);
  body.hidden = !subject.trim();
  const reason = $("askWhy");
  reason.textContent = plain(why);
  reason.hidden = !why;
  const field = $("askField");
  field.innerHTML = "";
  const input = askInput(req, field);
  $("askOk").textContent = req.method === "confirm" ? "Approve" : "OK";
  // Esc closes a dialog with no returnValue, which is already "declined". What must not happen is a
  // stray Enter approving something: the cancel button holds the focus, so it is what Enter hits.
  setTimeout(() => dlg.querySelector("menu button")?.focus(), 0);
  dlg.returnValue = "";
  dlg.showModal();
  // pi refuses a timed question on its own when the time is up and does not say so: past that, an
  // answer reaches nobody, so the dialog goes and approving it is not reported.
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
    // A yes is what you look at next, wherever you had scrolled to — as what you send is. A no or an
    // Esc leaves the page where it was: dismissing an interruption is no ask to follow it.
    if (ok) {
      atBottom = true;
      scroll();
    }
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
/** One message is one message. Ten images is already an unusual one, and a hundred is a mistake. */
const MAX_IMAGES = 10;

function addFile(file) {
  if (!file) return;
  if (images.length >= MAX_IMAGES) return row("notice", "", "up to " + MAX_IMAGES + " images per message; the rest were left out");
  // Refused, not relabelled. An SVG or a TIFF used to be sent as "image/png" — bytes claiming to be
  // something they are not, which neither an <img> nor a model can decode, and the only sign of it
  // was a broken thumbnail. The same notice the ten-image cap uses, because it is the same answer:
  // this is not going with the message, and here is why.
  if (!IMAGE_TYPE.test(file.type || "")) return row("notice", "", (file.type || "that file") + " is not an image this can send; attach PNG, JPEG, GIF, WebP or AVIF");
  const r = new FileReader();
  r.onload = () => { images.push({ type: "image", data: String(r.result).split(",")[1], mimeType: file.type }); drawThumbs(); };
  r.readAsDataURL(file);
}
/**
 * On a phone, tapping a button beside the box first blurs the box — which dismisses the soft
 * keyboard, which relayouts the page — and the tap then lands wherever that button used to be.
 * "send" appears dead. Taking the focus steal away makes the click land where you aimed it. This
 * is not visible in a desktop browser, which has no soft keyboard to dismiss.
 */
for (const b of document.querySelectorAll("form#composer button")) {
  b.addEventListener("pointerdown", (e) => e.preventDefault());
}

$("attach").onclick = () => $("file").click();
$("file").onchange = (e) => { for (const f of e.target.files) addFile(f); e.target.value = ""; };
$("input").addEventListener("paste", (e) => {
  // Every image type the clipboard offers, so addFile is the one place that decides which of them
  // can actually be sent — the picker and a paste then accept exactly the same set.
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
  // Typed rather than clicked, which is how these get used once they are a habit. They run here
  // instead of being sent: anything attached stays in the tray, and a session about to be replaced
  // is not given a message it would carry nowhere.
  if (pageCommand(text)) return;
  saidFirst(text);
  // What you send is what you look at next, wherever you had scrolled to.
  atBottom = true;
  scroll();
  // '/session export|import' are the archive commands here. pi's own '/session' is a terminal
  // command that does not exist over rpc, so the two-word spelling is free to mean the extension's.
  text = text.replace(/^\/session\s+(export|import)\b/i, (_m, sub) => "/session-" + sub.toLowerCase());
  const payload = { text, images };
  const shown = text + (images.length ? "\n[" + plural(images.length, "image") + "]" : "");
  // Drawn at once only when it is next: with anything already queued it would be drawn above what runs
  // before it; pi's own echo draws it in place when its turn comes.
  if (!busy && !(state.requests || []).length) {
    row("user", "you", shown);
    drewLocally.push(shown);
    // A message pi never echoes back must not sit here waiting to swallow a later one.
    if (drewLocally.length > 20) drewLocally.shift();
  }
  images = []; drawThumbs();
  // A send that neither succeeds nor fails is a send the browser has queued behind its connection
  // pool — every other tab of this address holding a stream is the usual reason (#14). The fetch is
  // not given up on; the page says what is happening instead of looking alive.
  await sendPrompt(payload);
  refreshList().catch(() => {});
};

/** The send of one composed message: what the page says while it is in the air, and what the answer
 * means for the rows. A send that neither succeeds nor fails is a send the browser has queued behind
 * its connection pool — every other tab of this address holding a stream is the usual reason (#14).
 * The fetch is not given up on; the page says what is happening instead of looking alive. */
async function sendPrompt(payload) {
  const slow = setTimeout(() => { statusEl.textContent = "still sending — if it never lands, close the other tabs of this address"; }, SEND_WATCHDOG_MS);
  let r;
  try {
    r = await api("/prompt", payload);
  } finally {
    clearTimeout(slow);
    if (statusEl.textContent.startsWith("still sending")) statusEl.textContent = busy ? "working…" : "";
  }
  if (!r.success) row("err", "Error", r.error || JSON.stringify(r));
  // The session is open in a terminal, which holds it: that terminal answers (owner decision O2).
  else if (r.elsewhere) row("notice", "", "open in a terminal: answered there");
  // This page's own pi holds the session but shows an older copy of it: nothing may write into it
  // until pi reads it again (the server asks once pi is idle), and the message waits until then.
  else if (r.aside) row("notice", "", "this page shows an older copy of this conversation: your message is answered once it reads the new one");
  else if (r.queued) refresh();
}
$("stop").onclick = () => api("/abort", {});

// The rows of the last search: a new search replaces them, and closing the bar takes them away.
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
const FIND_MAX = 50; // the server stops at this many hits
$("findq").oninput = () => {
  clearTimeout(findTimer);
  findTimer = setTimeout(async () => {
    const q = $("findq").value.trim();
    if (q.length < 2) { $("findn").textContent = ""; clearFind(); return; }
    const r = await api("/find", { q });
    if ($("findq").value.trim() !== q) return; // a newer search is on its way
    const hits = r.hits || [];
    const count = hits.length >= FIND_MAX ? FIND_MAX + "+ hits" : plural(hits.length, "hit");
    $("findn").textContent = hits.length > FIND_SHOWN ? count + ", first " + FIND_SHOWN + " shown" : count;
    clearFind();
    // Results go into the feed rather than a separate pane: it is where you were already reading.
    // row() gives back the text of a row; the row is its parent.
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
  // pi hands back the forked message; put it where it came from. pi forked into a new conversation,
  // and the page usually hears of that after this answer: the text then moves with the composer.
  $("input").value = r.data?.text ?? "";
  // Kept as this conversation's draft until pi's fork moves the page, which takes it along; if
  // that move is late or never comes, the text is still saved here.
  saveDraft();
  if (SESSION === from && $("input").value) carryComposer = $("input").value;
  autoGrow();
  // The branch moved, so the conversation is taken again — through resync, which is the one path
  // that also resets what the page is counting against and drains what arrived meanwhile. This used
  // to be a second copy of it, and the copy was missing all three of those.
  // Only claim the message is back if it is. pi hands one back when there was one to hand back.
  await resync($("input").value ? "forked from your last message — it is back in the composer" : "forked from your last message");
};
$("save").onclick = async () => {
  const r = await api("/export", {});
  if (!r.success) { row("notice", "", "export failed: " + (r.error || "")); return; }
  // The artifact itself is the feedback: where it went, in words, and the words open it — the bare
  // machine filename with no directory was save-as-export-into-an-invisible-location.
  const b = row("notice", "", "saved ");
  const display = str(r.data?.display || r.data?.path || "");
  // A file route is key-authenticated: a browser navigation carries no header, so the address takes
  // a key minted for this path — the same one every other file link here uses.
  const href = await fileUrl(display);
  if (!href) { b.textContent = "saved " + display; return; }
  const a = document.createElement("a");
  a.textContent = display;
  a.href = href;
  a.target = "_blank";
  b.append(a);
};
// pi-loops' /share renders and redacts, then asks — the dialog arrives here like any other.
$("share").onclick = () => api("/share", {});


/**
 * Compact, and say what it did.
 *
 * "context compacted" on its own is the reason nobody trusted this button: compaction costs a model
 * call and throws most of the conversation away, and a line that reports neither is asking to be
 * taken on faith. pi hands back what it was and what it became, so that is what goes on the screen.
 */
function compactionLine(result, aborted, errorMessage, automatic) {
  if (aborted) return "compaction aborted";
  if (!result) return "compaction failed: " + (errorMessage || "no reason given");
  // Thousands where there are thousands. A summary that came out at 312 tokens was reported as
  // "0k", which reads as "gone" rather than "small" — and the numbers either side of that arrow are
  // the whole reason the line exists.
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

/** Why the next reload is happening, when it is happening because somebody asked for it. */
let swapWhy = "";
/**
 * A swap is waiting for its answer. The new session's events can arrive before the event that moves
 * this page to its id: reloaded on the first of them, the page read the old id's history, which the
 * server opens as that conversation in a pi of its own, and reloaded again on every event after,
 * each time without the reason. Events wait for the answer, which carries the new id.
 */
let swapPending = false;

/**
 * Start a new session, or go back to one.
 *
 * Nothing is deleted by either: the session being left is a file on disk that resume lists, which
 * is the difference between this and clearing a terminal.
 */
async function swap(call, body, why) {
  // Said before the request, not after it. The new session starts announcing itself the moment pi
  // swaps — and those events carry the new epoch, so the reload is often already under way by the
  // time this call returns. Setting the reason afterwards lost the race every time in a browser and
  // never once against a stand-in: what you got was "the session restarted", over an empty feed,
  // for a session you had just asked to start.
  swapWhy = why;
  const note = row("notice", "", "switching…");
  swapPending = true;
  const r = await api(call, body);
  swapPending = false;
  const held = waiting.splice(0, waiting.length);
  if (r.success && !r.data?.cancelled && typeof r.sessionId === "string" && r.sessionId && r.sessionId !== SESSION) {
    // Moved first, then one reload, for the reason given; what waited is applied after it.
    carryComposer = null;
    moveTo(r.sessionId);
    waiting.push(...held);
    await resync(reloadReason());
    return;
  }
  for (const ev of held) applyEvent(ev);
  // Mid-turn the server refuses rather than asking, and its refusal says what to do about it. A
  // dialog here would be a second way to answer the same question, on the one screen where the
  // turn it is about is already visible.
  // A conversation already open in the page has one pi, in another tab or child: the refusal says
  // where, and going there is the switch that was asked for.
  if (!r.success && typeof r.url === "string" && r.url.startsWith("/c/")) { swapWhy = ""; note.textContent = "open in another tab: going to it…"; location.assign(r.url + "#chat"); return; }
  if (!r.success) { swapWhy = ""; note.textContent = plain(r.error || "could not switch conversation"); return; }
  if (r.data?.cancelled) { swapWhy = ""; note.textContent = "an extension stopped the switch"; return; }
  // The feed is not cleared here. The epoch changed under the page, and the reload that follows is
  // the same one a restarted server gets — one path, already tested, rather than two that drift.
  refresh();
}

/**
 * The commands the page runs itself. Returns true when the line was one of them.
 *
 * The server keeps the same list and refuses these on the prompt route, so a tab left open across
 * an upgrade is told to reload rather than having /clear delivered to the model as two words.
 */
function pageCommand(text) {
  const m = /^\/(\w[\w-]*)\s*([\s\S]*)$/.exec(text.trim());
  if (!m) return false;
  const name = m[1].toLowerCase();
  const rest = m[2].trim();
  if (name === "session" && /^(export|import)\b/i.test(rest)) return false; // an extension command, sent as one
  if (name !== "clear" && name !== "new" && name !== "resume" && name !== "compact" && name !== "sessions" && name !== "session") return false;
  row("user", "you", text.trim());
  if (name === "compact") compactNow(rest);
  else if (name === "resume") openSessions();
  else if (name === "sessions") listSessionsHere();
  else if (name === "session") row("system", "session", "usage: /session export [path] [--exclude-triggers] | /session import <path>\n/sessions lists this project's sessions; the header shows this one's model, cost and context.");
  else newHere();
  return true;
}

/* /sessions: one line per session, newest first — short id, when it started, what was first said. */
async function listSessionsHere() {
  const r = await api("/sessions");
  const list = r.sessions || [];
  if (!list.length) return row("system", "sessions", "(no sessions for this project yet)");
  const lines = list.map((s) => {
    // The page's own time words, as every other time on it, not pi's UTC stamp as stored.
    const when = clock(s.startedAt);
    const said = plain(s.name || s.first || "").replace(/\s+/g, " ");
    return String(s.id).slice(0, 16) + "  " + when + (s.current ? "  [this one]" : "") + "  " + clipChars(said, 80);
  });
  row("system", "sessions", lines.join("\n"));
}

$("compact").onclick = () => compactNow("");
/** A new session in this page's pi: /clear or /new typed. */
function newHere() { swap("/session/new", {}, "new conversation — the one you left is in the list"); }

/** The sessions of this project, newest first — the conversation, not the filename. */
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
    // Everything drawn from a file or from pi goes through plain(), panel and feed alike. It matters
    // most here: this is the control that decides which conversation comes back, and a bidi override
    // in a name makes one of them read as another.
    title.textContent = plain(s.name || s.first || "") || "(nothing said yet)";
    const meta = document.createElement("span");
    const when = clock(s.mtimeMs);
    // The count is what was read, and only part of a long session is read: say "20+" rather than
    // a number that is quietly wrong.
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
// Outside a form, so nothing closes the dialog for it: an MCP list, a tool list or a run's transcript.
$("detailClose").onclick = () => $("detail").close();
$("model").onchange = async (e) => {
  // Remembered here and nowhere else, so the next time this browser opens the picker the ones you
  // reach for are at the top of it.
  const was = remembered("models", "").split(",").filter(Boolean);
  remember("models", [e.target.value, ...was.filter((m) => m !== e.target.value)].slice(0, 5).join(","));
  const r = await api("/model", { model: e.target.value });
  if (!r.success) row("err", "Error", r.error || "model not available — check credentials");
  refresh();
};
$("thinking").onchange = (e) => api("/thinking", { level: e.target.value }).then(refresh);


/** The matrix as an SVG. One rect per dark module; a version 6 code is 41 across, which is fine. */
function qrSvg(q) {
  const quiet = 4;
  const span = q.size + quiet * 2;
  let rects = "";
  for (let r = 0; r < q.size; r++) {
    // One rect per run of dark modules rather than per module: fewer nodes, same picture.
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

  // The address this browser reached, first: under tailscale serve that is the tailnet name, and
  // it is the only one anybody had to configure. Then whatever else the machine can see — which is
  // a guess, so when there is more than one the choice is offered rather than made.
  const thisWindow = location.origin + "/";
  const loopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/)/.test(thisWindow);
  const candidates = (loopback ? [] : [{ url: thisWindow, via: "this window" }]).concat(r.addresses || []);
  // No device but this one can reach the page: a code would be a grant nobody can use, so it is
  // retired at once and the dialog says only how to make the page reachable.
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
    // Each command on a line of its own, to copy: a command inside a sentence is retyped by hand.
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
/** A shell command as a line of its own: the command, and a Copy button for it. */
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
/**
 * Closing the dialog retires the code. It is a live grant that a camera resolves in one frame, so
 * leaving it armed — and on screen behind whatever you do next — because nobody pressed anything
 * is the wrong default.
 */
function closePairing() {
  $("pairQr").innerHTML = "";
  $("pairCode").textContent = "";
  $("pairWhere").textContent = "";
  $("pairdlg").close();
  api("/pair", { cancel: true });
}
$("pairClose").onclick = closePairing;
$("pairdlg").addEventListener("close", () => { if ($("pairCode").textContent) closePairing(); });

/**
 * Clicking away from a dialog closes it. A native <dialog> does not do this on its own: the
 * backdrop is drawn by the browser and takes the click, so the click target is the dialog element
 * itself while the point is outside its box. That is the test.
 */
for (const dlg of document.querySelectorAll("dialog")) {
  dlg.addEventListener("click", (e) => {
    if (e.target !== dlg) return; // a click on something inside it
    const r = dlg.getBoundingClientRect();
    const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    if (outside) dlg.close();
  });
}

/** The sheet's two groups: what acts on this conversation, and what sets up this browser. */
const MENU_GROUPS = [
  ["Conversation", ["reload", "find", "undo", "save", "share", "compact", "resume"]],
  ["Settings", ["theme", "notifyMe", "adddev"]],
];
/** On a phone the title has the header to itself: the pickers are at the top of the menu's first group. */
const PICKERS = ["model", "thinking"];
/**
 * Whether the header does not show a control now, hidden itself or inside a hidden row. The
 * stylesheet decides, by the width of the conversation and of the window, so ⋯ holds exactly what
 * the header leaves out and nothing else.
 */
const offHeader = (el) => !el.getClientRects().length;
/**
 * The same buttons, moved rather than duplicated: a second copy means two of every id, two
 * handlers, and one of them going stale the next time somebody edits the other. Opening ⋯ carries
 * what the header leaves out into the menu; closing it, by any means the browser offers, carries
 * them back.
 */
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
  // Back into the header in its own order, which is the menu's order too.
  for (const [, ids] of MENU_GROUPS) $("actions").append(...ids.map($));
  $("menuBody").innerHTML = "";
});
/**
 * The menu gets out of the way *before* the button does its job, not after. Capture phase, so this
 * runs first and an action that moves focus can do so after the menu closes.
 */
$("menuBody").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") $("menu").hidePopover(); }, true);

/**
 * This page against the one the server would send now. They differ when something was installed
 * while this window was open — at which point everything still looks fine and none of the fixes in
 * the new version are running here, because they are not in this document.
 */
function checkAge(s) {
  if (!s?.version || s.version === PAGE_VERSION || PAGE_VERSION === "__" + "VERSION__") return;
  const bar = $("stale");
  bar.hidden = false;
  bar.textContent = "This window is running v" + PAGE_VERSION + "; v" + s.version + " is installed. Reload to use it.";
}
$("stale").onclick = () => location.reload();

/**
 * Both of these are a preference about this browser and nothing else — no server, no session, no
 * other device. localStorage is where that belongs, and it is allowed to fail: a private window,
 * a browser set to block site data, a thumbnailer. The page has to come up either way.
 */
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
    // Nothing to do and nothing worth saying: the preference simply does not outlive the tab.
  }
}

// What you have typed and not sent is the only copy of it, and this page reloads for its own
// reasons: the header button, the banner that says the page is stale, a phone that discards a
// backgrounded tab. None of them should cost a prompt. sessionStorage rather than localStorage,
// because two tabs of this address are open at once by design and one tab's typing must not land in
// the other's box. As with the theme, the store may refuse — that costs the draft, never the page.

/** One draft per conversation: a row of the list loads another conversation in this same tab. */
const draftKey = () => "pi-web-draft:" + SESSION;
/**
 * The text an Undo put back, until pi's move to the forked conversation arrives: the composer goes
 * with it while it still holds that text. A send or an edit in between keeps it where it is.
 * @type {string | null}
 */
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
    // A tab open across the upgrade kept its draft under the one key of before: it is this one's now.
    const old = sessionStorage.getItem("pi-web-draft");
    if (old === null) return "";
    sessionStorage.removeItem("pi-web-draft");
    sessionStorage.setItem(draftKey(), old);
    return old;
  } catch (_) {
    return "";
  }
}
/**
 * The text in the box, kept as it changes. Only the text: an attached image is one gesture to redo.
 * Recalling a sent prompt with the up-arrow deliberately does not come through here — it is a look at
 * something that already exists elsewhere, and storing it would drop the one copy of what does not.
 */
function saveDraft() {
  try {
    const text = $("input").value;
    if (text) sessionStorage.setItem(draftKey(), text);
    else sessionStorage.removeItem(draftKey());
  } catch (_) {
    // Nothing to do and nothing worth saying: the draft simply does not outlive a reload.
  }
}

/**
 * The box grows with what is in it, up to the ceiling the stylesheet already puts on it. The order
 * matters: scrollHeight is measured against the height the box has now, so it is set back to auto
 * first — assigned straight back, the box can only ever get taller, and a shorter prompt would sit in
 * a slot as tall as the last one. The cap stays in CSS (max-height:40vh) rather than being said
 * twice, so past it the box scrolls exactly as it did before.
 */
function autoGrow() {
  const el = $("input");
  el.style.height = "auto";
  // scrollHeight leaves out the border, and these boxes are border-box: without it added back, the
  // content overflows by exactly the border and a box that fits its text shows a scrollbar anyway.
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
/**
 * One button, two jobs, because the panel means two different things depending on the width. On a
 * narrow screen it is a drawer that slides over the conversation; on a wide one it is a column that
 * can be given back to the conversation, and that choice is worth remembering.
 */
function applyPanel(hidden) {
  side.classList.toggle("hidden", hidden);
  // Up to 1100 px the button opens a drawer, and it says whether that drawer is open, not the wide
  // column's remembered choice (#474).
  $("drawer").setAttribute("aria-expanded", String(narrowDesk() ? side.classList.contains("open") : !hidden));
}
let panelHidden = remembered("panel", "shown") === "hidden";
// At home the rail starts put away, said in one line, so the inbox is what is read (#467); its own
// choice is remembered apart from the conversation's.
let homePanelHidden = remembered("homePanel", "hidden") === "hidden";
applyPanel(panelHidden);
function atHome() { return document.body.dataset.pane === "inbox"; }
function narrowDesk() { return !!(window.matchMedia && window.matchMedia("(max-width:1100px)").matches); }
/** The rail as the pane that shows wants it: home's choice at home, the conversation's elsewhere. */
function applyPanelHere() {
  applyPanel(atHome() ? homePanelHidden : panelHidden);
  drawLoopsSummary();
}
/** Show the loops from home: the drawer on a narrower window, the rail (remembered) on a wide one. */
function showLoopsRail() {
  if (narrowDesk()) return setDrawer(true);
  if (atHome() && homePanelHidden) {
    homePanelHidden = false;
    remember("homePanel", "shown");
  }
  applyPanelHere();
}
let loopCounts = { loops: 0, rules: 0 };
/** Home's one line for a rail that is put away: how many loops and rules, and how many fail (#467). */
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
// The line declares the drawer it controls, so it is a true toggle: a second press shuts it (#485).
$("loopsSummary").onclick = () => (narrowDesk() && side.classList.contains("open") ? shutDrawer() : showLoopsRail());
// Crossing 1100 px turns the column into the drawer or back: the button and the line follow.
window.matchMedia?.("(max-width:1100px)")?.addEventListener?.("change", () => {
  // Past 1100 px the column is no drawer: one left open would keep taking Escape from the page.
  if (!narrowDesk() && side.classList.contains("open")) setDrawer(false);
  applyPanelHere();
});
/** Open or shut, in one place, so the scrim can never disagree with the drawer. */
let drawerOpener = null;
function setDrawer(open) {
  const was = side.classList.contains("open");
  side.classList.toggle("open", open);
  $("scrim").hidden = !open;
  $("drawer").setAttribute("aria-expanded", String(open));
  $("loopsSummary").setAttribute("aria-expanded", String(open));
  if (!open || was) return;
  // The drawer covers the page like a dialog, so the keyboard goes where the eye goes, and comes
  // back to what opened it when it shuts (#485).
  const at = document.activeElement;
  drawerOpener = at && !side.contains?.(at) ? at : null;
  side.tabIndex = -1;
  side.focus?.({ preventScroll: true });
}
/** Shut the drawer from the keyboard: the focus goes back to the control that opened it. */
function shutDrawer() {
  setDrawer(false);
  drawerOpener?.focus?.({ preventScroll: true });
  drawerOpener = null;
}
$("scrim").onclick = () => setDrawer(false);
// A dialog over the drawer takes its own Escape first.
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape" || e.defaultPrevented || !narrowDesk() || !side.classList.contains("open")) return;
  if (e.target?.closest?.("dialog")) return;
  e.preventDefault();
  shutDrawer();
});

// The one button that is always the right answer when something looks wrong.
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
// Tapping the conversation puts the drawer away too, for the sliver of it the drawer leaves. A file
// link has no address until it is clicked: its key is good for one load.
feed.addEventListener("click", (e) => {
  setDrawer(false);
  const a = e && e.target && e.target.closest ? e.target.closest("a[data-file]") : null;
  if (!a) return;
  e.preventDefault();
  openFile(a.dataset.file).catch(() => {});
});

const pop = $("pop");
let completions = [], completionIdx = 0;
/**
 * Every keystroke asks for completions, and the answers do not necessarily come back in the order
 * they were asked for. Without this, typing "@src/we" quickly showed the whole of src/ — the reply
 * to "@src/" arriving after the reply to "@src/we" and overwriting it. Only the newest request is
 * allowed to draw.
 */
let popSeq = 0;
/**
 * Closing counts as newer, or an answer still in flight reopens what was just closed. Typing
 * "/compact keep the summary short" asks for completions on "/compact", closes the list on the
 * space, and then had the answer arrive and put it back — so Enter accepted "/compact" instead of
 * sending the line. Anything with an argument was reachable by mouse and not by typing.
 */
const hidePop = () => { popSeq++; pop.style.display = "none"; completions = []; };

async function updatePop() {
  const el = $("input");
  const upto = el.value.slice(0, el.selectionStart);
  const line = upto.split("\n").pop();
  const mine = ++popSeq;
  const r = await api("/complete", { text: line });
  if (mine !== popSeq) return; // something newer is already on its way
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
/** What a candidate would replace: the token the caret is sitting at the end of. */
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
/** What has been sent from this composer, for the up-arrow. Not window.history, which it shadowed. */
const sentPrompts = [];
let promptIdx = -1;
let promptDraft = "";

/**
 * Whether an input method is mid-word. Typing Chinese, Japanese or Korean means Enter picks a
 * candidate from the IME's own list — it is not a request to send anything, and treating it as one
 * sends half a sentence and clears what you were writing. The isComposing flag is the answer where
 * it is set; keyCode 229 says the same thing on browsers that only report it that way, and the last
 * milliseconds after composition ends cover the browsers that fire compositionend first and hand
 * the very same Enter to keydown afterwards.
 */
let composing = false;
let composedAt = 0;
/** Feeds midWord from one more field: whichever field composes, the state is the page's one IME. */
function trackComposition(el) {
  el.addEventListener("compositionstart", () => { composing = true; });
  el.addEventListener("compositionend", () => { composing = false; composedAt = Date.now(); });
}
trackComposition($("input"));
const midWord = (e) => composing || e.isComposing || e.keyCode === 229 || Date.now() - composedAt < 50;

/** Prompt history, but only while the caret is on the first/last line, so arrows still navigate
 * a multi-line draft. True when the key was taken. */
function promptHistoryKey(e) {
  if (completions.length || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return false;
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
    return true;
  }
  if (e.key === "ArrowDown" && atEnd && promptIdx >= 0) {
    promptIdx -= 1;
    el.value = promptIdx === -1 ? promptDraft : sentPrompts[sentPrompts.length - 1 - promptIdx];
    autoGrow();
    e.preventDefault();
    return true;
  }
  return false;
}

/** A key while the completion popover is open. True when the key was taken. */
function completionKey(e) {
  if (!completions.length) return false;
  if (e.key === "ArrowDown") { e.preventDefault(); completionIdx = (completionIdx + 1) % completions.length; renderCompletions(); return true; }
  if (e.key === "ArrowUp") { e.preventDefault(); completionIdx = (completionIdx - 1 + completions.length) % completions.length; renderCompletions(); return true; }
  if (e.key === "Tab") { e.preventDefault(); accept(completionIdx); return true; }
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    // A command you have typed out in full needs no completing, and Enter on it means run it —
    // which is what it means in a terminal. "/inbox" then Enter used to accept the completion it
    // was already equal to and add a space, so every argumentless command took two Enters. Only
    // when there is nothing left to add: a shorter prefix still gets the candidate, as before.
    const it = completions[completionIdx];
    if (it && completionToken(it) === it.value) { hidePop(); $("composer").requestSubmit(); return true; }
    accept(completionIdx);
    return true;
  }
  if (e.key === "Escape") { hidePop(); return true; }
  return false;
}

$("input").onkeydown = (e) => {
  if (midWord(e)) return;
  if (promptHistoryKey(e)) return;
  if (completionKey(e)) return;
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("composer").requestSubmit(); }
};
$("input").oninput = () => {
  const el = $("input");
  saveDraft();
  autoGrow();
  const line = el.value.slice(0, el.selectionStart).split("\n").pop();
  if (/(^\/[\w-]*$)|(@[^\s]*$)/.test(line)) updatePop(); else hidePop();
};

/**
 * Where the event stream had got to when this page last agreed with the server, and which run of the
 * server those numbers belong to.
 *
 * The feed is built by appending, which is what keeps a selection alive and a tool panel open — but
 * it also means an event that never arrives is simply missing, and the page goes quietly out of date
 * until someone reloads it. The numbers make that detectable: a jump means the stream dropped
 * something (a reconnect, a slow tab the browser suspended), and the answer is to take the transcript
 * again rather than carry on with a hole in it.
 */
let seen = 0;
let epoch;
/**
 * Taking the transcript again takes a moment, and events keep arriving while it happens. They used to
 * be drawn onto a feed that the resync was about to empty — so a message sent at exactly the wrong
 * moment went in and then vanished. They wait in the holding list instead, and are applied against
 * the numbering the new transcript establishes.
 */
let resyncing = false;
let behind = 0;
const waiting = [];

/** What to call this reload: what was asked for, if anything was, and once. */
function reloadReason() {
  const why = swapWhy || "this conversation started over or changed elsewhere — it was reloaded above";
  swapWhy = "";
  return why;
}

/**
 * Start the conversation again from the server's copy of it, and say why.
 *
 * Everything that throws the feed away goes through here — a gap in the numbering, a server that was
 * replaced, a session swapped, an undo that moved the branch. Undo used to do its own version of it
 * and the two drifted: that one left the sequence number and the epoch
 * pointing at a transcript it had just replaced, and dropped whatever was waiting to be applied.
 */
async function resync(why) {
  resyncing = true;
  feed.innerHTML = "";
  drawnViews.clear();
  toolGroup = undefined;
  openCalls.length = 0;
  blocks = new Map();
  // A dialog is offered again if the server still has it unanswered, and it does say so in /state.
  asked.clear();
  firstSaid = "";
  const again = await api("/history");
  for (const m of again.messages || []) renderMessage(m, false);
  watchRedrawn();
  seen = again.seq ?? seen;
  epoch = again.epoch ?? epoch;
  // Said after the clearing, or it would be the first thing the clearing removes.
  row("notice", "", why);
  feed.scrollTop = feed.scrollHeight;
  resyncing = false;
  behind = 0;
  // Whatever happened while we were reading: anything the transcript already covers is dropped by
  // the same rule as always.
  const held = waiting.splice(0, waiting.length);
  // An event of an earlier epoch numbered at or before the transcript is the session that was left
  // (the server's numbering runs on across a swap): drawn, it would reload the page again.
  for (const ev of held) if (!(ev.seq && ev.epoch && ev.epoch !== epoch && ev.seq <= seen)) applyEvent(ev);
  refresh();
}

/**
 * Point the page's routes and address at another conversation. The composer, the title and the
 * list follow at once: what was typed stays with the conversation it was typed in.
 */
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
  // Opening a conversation moves the picker to its project (#473); a new selection drops answers still on their way.
  listSelection = { cwd: undefined };
  forgetProjectViews();
  refreshList().catch(() => {});
}

/**
 * One event, against the numbering this page is counting on: already covered by the transcript, the
 * next one in sequence, or evidence that something in between never arrived.
 */
function applyEvent(ev) {
  // While a reload runs, every event waits for it, a replayed one too: a reload started by the replay
  // clears the feed, and the replay must not go on drawing into what it cleared (the history it reads
  // has those events already). Applied once the transcript is back.
  if (resyncing || swapPending) return void waiting.push(ev);
  // pi is in another conversation now (a new session, a resume).
  if (ev.type === "page_moved" && ev.sessionId) moveTo(ev.sessionId);
  if (!ev.seq) return handle(ev); // not numbered: nothing to reason about
  if (epoch && ev.epoch && ev.epoch !== epoch) {
    // A different run of the server: its numbers mean nothing next to the ones we were counting.
    epoch = ev.epoch;
    seen = ev.seq;
    void resync(reloadReason()).catch(() => {});
    return;
  }
  if (ev.seq <= seen) return; // already in the transcript we replayed
  if (ev.seq > seen + 1 && seen > 0) {
    // Something in between never arrived. Do not draw this one on top of the gap.
    seen = ev.seq;
    void resync("reconnected — the conversation above was reloaded").catch(() => {});
    return;
  }
  seen = ev.seq;
  handle(ev);
}

/**
 * This project's conversations, read by the server from pi's own files (GET /conversations): who
 * holds each, what needs you, what is queued. Showing them starts no pi. A row is a link, and picking
 * one loads that conversation's own page: that keeps one conversation per load true for everything
 * above it (the stream, the numbering, the draft), at the price of a load per switch.
 */
const LIST_EVERY_MS = 15000;
/** The last answer, when the list was last asked for, and a project chosen in the switcher (else the open conversation's). */
let listAnswer, listAt = 0, listSelection = { cwd: undefined };
/**
 * The last GET /automation answer for the selection shown. Every change of selection forgets it and asks
 * again, so the newest request is the only one whose answer may draw.
 */
let railAnswer, railSeq = 0, notesShown = [];
async function refreshRail() {
  const selection = listSelection;
  const seq = ++railSeq;
  // A row's note stays through the draws of the first answer asked for after it was set, and goes with the next one.
  const notes = [tuneNote, wakeNote, stateNote].map((m) => [m, [...m]]);
  if (!TOKEN) await tokenReady;
  const q = "?session=" + encodeURIComponent(SESSION) + (selection.cwd !== undefined ? "&cwd=" + encodeURIComponent(selection.cwd) : "");
  let body;
  try {
    body = await fetch("/automation" + q, { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    return; // the status bar says pi-loops is not answering; the rail drawn stays
  }
  if (seq !== railSeq) return;
  if (body && body.error === "no such project") {
    setListProject(undefined);
    refreshList().catch(() => {});
    return;
  }
  if (!body || !body.automation) return;
  for (const [m, said] of notesShown) for (const [k, v] of said) if (m.get(k) === v) m.delete(k);
  notesShown = notes;
  railAnswer = body;
  renderSidebar();
  if (state.automation) drawFrame(state);
}
/** The Loops answer for the project shown, with this conversation's runtime only when it is that project. */
function railState() {
  if (!railAnswer) return undefined;
  const own = railAnswer.own !== false;
  const mine = (v) => (own ? v : undefined);
  const { automation, cwd, runQueue, runQueueUnavailable } = railAnswer;
  return { automation, cwd, own, runQueue, runQueueUnavailable, lastPoll: mine(state.lastPoll), runtime: mine(state.runtime) };
}
/**
 * The rows on the screen, in order. Kept here rather than asked of the DOM, so the keys that move
 * through them never depend on a selector query.
 */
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

/**
 * Unread is this browser's own mark, "pi-loops-read:<id>": nothing on the server records that a
 * person has read a conversation; the New since you last looked line's cursor is per project, not per conversation.
 * The first load on a device counts everything before it as read; a conversation a terminal holds
 * is never unread, because the person is at that terminal; storage that refuses leaves nothing unread.
 */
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
/**
 * The conversation on the screen is read as of now: on every poll and, at most every two seconds,
 * on what streams in. A mark from the list's last draw lagged it by up to fifteen seconds, and an
 * answer that landed in between made the conversation just watched come back Unread.
 */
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

/** When, in the fewest characters that cannot be misread: now, 3m, 2h, else the day. */
function ago(iso) {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  const s = Math.max(0, (Date.now() - at) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return clock(iso).replace(/ \d\d:\d\d$/, "");
}

/** Who has it, in a word: a terminal, the page (open), pi-loops in the background, or no tag at all. */
const HOLDER_TAGS = { terminal: "terminal", page: "open", background: "pi-loops" };
function holderTag(r) {
  let text = HOLDER_TAGS[r.holder] ?? "";
  if (r.open && r.holder !== "page") text = text ? text + " · open here" : "open here";
  if (!text) return undefined;
  const tag = spanOf("who", text);
  // The one title a tag keeps: the label cannot say that this terminal (a one-shot run, or a window
  // whose copy is behind the file) answers nothing.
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
  // What people typed: plain() takes out what textContent does not stop (a bidi override reorders
  // the line drawn around it).
  const title = plain(str(r.title)).trim();
  // The row ends a long title with an ellipsis; the whole of it is a hover away.
  top.append(Object.assign(document.createElement("b"), { textContent: title || id.slice(0, 13), title: title || id }));
  const tag = holderTag(r);
  if (tag) top.append(tag);
  const when = spanOf("when", ago(r.lastActivityAt));
  when.title = clock(r.lastActivityAt);
  top.append(when);
  a.append(top);
  const meta = spanOf("cm");
  if (num(r.needsYou)) {
    // A flag, not a count (PRODUCT.md principle 6): the inbox's cards say what each one is.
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

/** The folder names more than one project of the list shares. */
function sharedNames(projects) {
  const seen = new Set(), shared = new Set();
  for (const project of projects) {
    const n = projectName(project.cwd);
    if (seen.has(n)) shared.add(n);
    seen.add(n);
  }
  return shared;
}

/** A project option's label: its folder name, told apart by the folder above when another project
 * shares it, and its open findings when it is not the one shown. */
function projectLabel(project, selectedCwd, shared) {
  const projectCwd = str(project.cwd);
  const name = projectName(projectCwd) + (shared.has(projectName(projectCwd)) ? " (" + projectName(projectParent(projectCwd)) + ")" : "");
  return name + (project.hasInboxFindings === true && projectCwd !== selectedCwd ? " · Open findings" : "");
}

function drawProjects(projects, current) {
  const picker = $("project");
  const selectedCwd = str(current);
  const key = JSON.stringify([projects.map((p) => str(p.cwd)), selectedCwd]);
  const rebuild = picker.dataset.n !== key;
  if (rebuild) picker.innerHTML = "";
  // Two projects with one folder name are told apart by the folder above, not by a hover (#456).
  const shared = sharedNames(projects);
  for (const [i, project] of projects.entries()) {
    const projectCwd = str(project.cwd);
    const label = projectLabel(project, selectedCwd, shared);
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
    picker.title = plain(selectedCwd);
  }
  // A pick the server could not list (a project gone) leaves the same options: the value is set back all the same.
  if (rebuild || picker.value !== selectedCwd) picker.value = selectedCwd;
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
  // Named as Needs you and News are, so the list is found under them; Today and Earlier sit under
  // it, and only when both are there: a label over the only group says nothing.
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
  // One row is in the Tab order, the open one or else the first; the arrow keys move between them.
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

/** The list, asked of the server. Not this conversation's route: it is the same for every page. */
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
    // No answer at all: the line above the composer says so, and the last list stays.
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

/**
 * This project's new findings, decisions first, from the server's one parser (src/inbox-card.ts).
 * Every button sends the finding's whole id and nothing that becomes a prompt: Approval and investigation
 * are a person's yes, which runs in the background in the run that reported the finding; No and
 * Dismiss open a form whose answer goes to the loop's next run; Cancel takes back a yes that
 * waits. All text goes in with textContent.
 */
let inboxAnswer;
/**
 * Cards acted on here, with the line the server answered: kept on screen until the next answers leave
 * them out. An `open` one is on a card that is still new and keeps its buttons (a yes taken back, or
 * a yes or dismiss that could not be sent); its line goes after a minute.
 */
const inboxDone = new Map();
/** The controls of each card drawn now, by finding id: what a redraw reads back and where the focus goes. */
const cardParts = new Map();
let newsOpen = false;
const NEWS_SHOWN = 5;
/** Whether Handled shows its settled cards: closed on each load, kept across redraws. */
let handledOpen = false;
/** One loop's findings, from its row's count (#442): the cards of other loops are put aside until Show all. */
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
/** The news cards whose long text is shown whole, by finding id, so a redraw keeps them open. */
const openBodies = new Set();
const CLAMP_CHARS = 180;
/**
 * The forms opened on cards, by finding id: open or not, the option chosen, what is typed and its
 * selection. Kept here and not in the DOM, so the list's redraw loses none of it, and closing a form
 * keeps them for when it is opened again. A successful answer forgets it; so does the finding leaving
 * the answer.
 */
const openForms = new Map();
/** The most a reason may hold: the server's cap (INBOX_TEXT_MAX_CHARS, src/protocol.ts). */
const REASON_MAX = 500;
/** The one reason a form sends: the option, the comment, both as "<option>: <comment>", or none. */
const reasonOf = (choice, comment) => (choice && comment ? choice + ": " + comment : choice || comment);
/** The findings whose answer is being posted now: their cards stay drawn with every control off until the server answers. */
const sending = new Set();
const formOf = (id) => {
  if (!openForms.has(id)) openForms.set(id, { open: false, choice: undefined, text: "", selStart: null, selEnd: null });
  return openForms.get(id);
};
/** Reads each form's text and selection off the screen before a redraw; returns the card control that has the focus. */
function keepForms() {
  const active = document.activeElement;
  let focus;
  for (const [id, parts] of cardParts) {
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
  }
  return focus;
}
/** The comment field's selection as it was left, when its form is open with one. */
function restoreCommentSelection(id, parts) {
  const f = openForms.get(id);
  if (typeof f?.selStart !== "number" || typeof f?.selEnd !== "number") return;
  if (typeof parts.field.setSelectionRange === "function") parts.field.setSelectionRange(f.selStart, f.selEnd);
  else {
    parts.field.selectionStart = f.selStart;
    parts.field.selectionEnd = f.selEnd;
  }
}

/** After a redraw, restores the focused card control and a comment's selection. */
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
  if (focus.act === "card" || focus.act === "body") {
    parts.card.tabIndex = -1;
    return void parts.card.focus(options);
  }
  const control = parts.buttons.find((b) => b.dataset.act === focus.act && (focus.act !== "reason" || b.dataset.reason === focus.reason));
  if (!control) return;
  control.focus(options);
  if (focus.act === "comment") restoreCommentSelection(focus.id, parts);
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
    return; // the list says the server is not answering; the last cards stay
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
  // The panel's inbox count is these cards' (renderSidebar).
  renderSidebar();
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

/** A button of the page's rows and cards: its label, the action it names (`data-act`, which a card's click reads), primary or not, off while the page is down. */
function inboxButton(label, act, primary) {
  const b = document.createElement("button");
  b.type = "button";
  if (act) b.dataset.act = act;
  if (primary) b.className = "primary";
  b.textContent = label;
  b.disabled = down;
  return b;
}

/** What filed a card: a rule's condition (src/inbox-card.ts), or the loop's label. */
function originLabel(c) {
  if (c.rule) return "rule " + (c.rule.condition ? plain(str(c.rule.condition)) : str(c.rule.id).slice(0, 12));
  return (c.loop && (c.loop.label || c.loop.name)) || str(c.source).replace(/^cron:/, "");
}
/** Whether the listed cards come from more than one loop or rule: only then does a card say which. */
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

function riskyApproval(c) {
  return c.kind === "decision" && !!c.question && typeof c.question === "object" && c.status === "new";
}

/** The card's head: its flags before the text, the headline, the checker's mark and when it came. A control-plane call (cron_remove and the like) has no command: the card names an action, not a command (#477). */
function inboxCardHead(c, decision, risky) {
  const head = document.createElement("div");
  head.className = "ih";
  if (decision) head.append(textEl("span", "flag", "⚑"));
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
  return head;
}

/** The decision's body: its command whole as written, what it waits on or why it asks, and what yes means. A question's command is a field of its own, drawn whole as written under who asks (design 6.1): never cut from a text. */
function appendDecisionBody(card, c, q) {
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
}

/** The yes and no of a card that can be answered: the verbs under it, a finding's as a decision's. */
function appendCardVerbs(card, c, decision, yes, newsBody, stat, parts) {
  // A cancel made here says so on the card, which is new again and is answered as any new one.
  const no = inboxButton(decision ? "No…" : "Dismiss…", "no");
  const kept = openForms.get(c.id);
  stat.hidden = !!(kept?.open && inboxDone.get(c.id)?.withdrawn);
  no.setAttribute("aria-expanded", String(!!(kept && kept.open)));
  const actions = [inboxButton(yes, "claim", decision), no];
  const reading = openRun(c);
  if (decision) {
    appendCardActions(card, undefined, [...actions, ...reading]);
  } else {
    // The verbs of a finding are on the card, as a decision's are: two small ones, and the
    // disclosure that once hid them was the size of one of them — a click for no cleanness.
    appendCardActions(card, newsBody?.button, [...reading, ...actions]);
  }
  return { actions, reading, kept };
}

/** The no's reasons: the chips the answer offers, the comment with room for the longest of them inside the server's cap, and the form's own key handling. */
function buildWhyForm(c, decision, q, kept, parts) {
  // A decision's no answers "should I do this?"; a finding's dismiss answers "is this real?". A
  // question about a call keeps the finding's chips.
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
  // Room for the longest option, ": " and the comment inside the server's cap.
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
  return { why, field, options, submit, choices };
}

/** A card that can be answered: its verbs, the no's form, and the click that answers. */
function appendAnswerableSection(card, c, decision, q, yes, newsBody, stat, parts) {
  const { actions, reading, kept } = appendCardVerbs(card, c, decision, yes, newsBody, stat, parts);
  const { why, field, options, submit, choices } = buildWhyForm(c, decision, q, kept, parts);
  card.append(why);
  parts.why = why;
  parts.field = field;
  parts.options = options;
  parts.submit = submit;
  // The controls that can send an answer, including the form: a post cannot be sent twice.
  parts.buttons = [...actions, ...reading, ...options, field, ...choices.children];
  card.addEventListener("click", (e) => onCardClick(c, e && e.target, parts));
}

/** The run a card's transcript offers for reading, or nothing when the server sent no transcript. */
function openRun(c) {
  return c.hasTranscript ? [inboxButton("Open the run", "run")] : [];
}

/** The verbs of a card that cannot be answered: a yes that waits can still be taken back, and a
 * transcript keeps its Open the run in every state — reading what the run said is not an answer,
 * and the handled card is exactly where the person looks for what became of it. */
function appendHandledVerbs(card, c, done, newsBody, parts) {
  const waiting = c.cancel && (!done || done === c.line);
  const reading = openRun(c);
  if (!waiting && !reading.length) {
    if (newsBody) card.append(newsBody.button);
    return;
  }
  parts.buttons = [...(waiting ? [inboxButton("Cancel", "withdraw")] : []), ...reading];
  appendCardActions(card, newsBody?.button, parts.buttons);
  card.addEventListener("click", (e) => onCardClick(c, e && e.target, parts));
}

/** One card. "done" is the line an action here was answered with. */
function inboxCardEl(c, done, reopened) {
  const card = document.createElement("article");
  const decision = c.kind === "decision";
  // A tool approval that waits asks to run a command the unattended policy held back (#466): it is
  // marked before its text is read, so an ordinary recommendation beside it cannot pass for it. One
  // already answered, under Handled, is not marked. Yes stays one click.
  const risky = riskyApproval(c);
  card.className = "icard" + (decision ? " decision" : " news") + (risky ? " risky" : "");
  card.dataset.inb = str(c.id);
  card.append(inboxCardHead(c, decision, risky));
  const q = decision && c.question && typeof c.question === "object" ? c.question : undefined;
  let newsBody;
  if (decision) appendDecisionBody(card, c, q);
  else if (c.body) newsBody = appendNewsBody(card, c);
  const answerable = (!done || reopened) && c.status === "new";
  if (manyOrigins()) card.append(textEl("div", "im", originLabel(c)));
  const yes = inboxYesLabel(q, decision);
  const stat = textEl("div", "cstat", done || c.line || "");
  stat.setAttribute("role", "status");
  const parts = { card, newsBody, stat, buttons: [], why: undefined, field: undefined, options: [], submit: undefined };
  if (answerable) {
    appendAnswerableSection(card, c, decision, q, yes, newsBody, stat, parts);
  } else {
    appendHandledVerbs(card, c, done, newsBody, parts);
  }
  finishInboxCard(card, c, stat, parts);
  return card;
}

/** The yes a card offers: a question's as written, a decision's plain, a finding's investigation. */
function inboxYesLabel(q, decision) {
  return q ? (q.command !== undefined ? "Yes, run it once" : "Yes, allow it once") : decision ? "Yes, do it" : "Ask pi to investigate";
}

/** The card's ending: its buttons frozen while its answer is being sent, the status line under all of it. */
function finishInboxCard(card, c, stat, parts) {
  if (sending.has(c.id)) for (const b of parts.buttons) b.disabled = true;
  card.append(stat);
  cardParts.set(c.id, parts);
}

/** News text stays selectable; a native control appears only when the three-line preview clips. */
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

/** Read every paragraph's clipping before changing visibility, so sibling layout does not affect a measurement. */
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

/** A press on a card, read off the button's data-act; the finding is the card's, never a position. */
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
/** Closes a card's form and sends nothing; what was chosen and typed waits for the next time it opens. `back` gives the focus to Dismiss… or No…. */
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

/** The line that says the inbox shows one loop's findings, with the way back to all of them. */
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
// Threads over the inbox's cards (src/inbox-card.ts threads): a card with `re` belongs right under
// its root's card; one whose root is not listed, or is itself a reply, stands alone.
function buildThreads(cards, handledAll) {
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
  return { rootOf, replies };
}

/** The inbox, above the conversations: what needs you, then news, then what was handled. */
function drawInbox(nextFocus) {
  const needs = $("needsSlot");
  let slot = needs;
  const a = inboxAnswer;
  const focus = keepForms();
  // What the redraw replaces and must hand its focus back to: the seen line's mark, the older
  // cards' button, the Handled toggle.
  const captureFocus = () => ({
    seen: !!document.activeElement && !!document.activeElement.dataset && document.activeElement.dataset.act === "seen",
    older: document.activeElement?.dataset?.act === "more",
    toggle: !!document.activeElement && document.activeElement.className === "grpt",
  });
  const focused = captureFocus();
  const seenFocused = focused.seen;
  const olderFocused = focused.older;
  const toggleFocused = focused.toggle;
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
  const { rootOf, replies } = buildThreads(cards, handledAll);
  // The proposals once a redraw: a waiting one is a need; an answered one's minute as a receipt is
  // no need, so it waits for the Handled section, as a card acted on here does.
  const proposalsAll = loopFilter ? [] : inboxProposalRecs();
  const waitingProposals = proposalsAll.filter((rec) => !rec.line);
  const receiptProposals = proposalsAll.filter((rec) => rec.line);
  const w = newWindow(a);
  const listedIds = new Set(cards.map((c) => c.id));
  const threadInWindow = (c, window) => isNew(c, window) || (replies.get(c.id) || []).some((r) => listedIds.has(r.id) && isNew(r, window));
  const threadNew = (c) => !!w && threadInWindow(c, w);
  // Newest first, as a feed reads: a thread by its latest listed card, so a new reply brings its
  // thread up; the same time keeps the server's order reversed. The new threads are then one run.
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
  // Tool approvals first, newest first among them, then the other decisions (#466): a newer
  // recommendation cannot push a risky command below it.
  const classifyRoots = () => {
    const roots = cards.filter((c) => c.kind === "decision" && rootOf(c) === undefined);
    const isApproval = (c) => !!c.question && typeof c.question === "object";
    return {
      decisions: [...newestFirst(roots.filter(isApproval)), ...newestFirst(roots.filter((c) => !isApproval(c)))],
      news: newestFirst(cards.filter((c) => c.kind !== "decision" && rootOf(c) === undefined)),
    };
  };
  const { decisions, news } = classifyRoots();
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
  // The decisions and proposals: what needs the person, newest first, approvals before the rest.
  const drawDecisionSection = () => {
    if (decisions.length || waitingProposals.length) group("Needs you");
    const d0 = decisions.findIndex(threadNew);
    decisions.forEach((c, i) => { if (i === d0) line(); add(c); });
    for (const rec of waitingProposals) slot.append(rec.card);
  };
  // The news, newest first in one run from the first new thread, folded at the end unless opened;
  // what Mark project seen just cleared stays visible.
  let olderButton;
  const drawNewsSection = () => {
    if (news.length) group("News");
    const n0 = news.findIndex(threadNew);
    const marked = seenState.get(a.cwd);
    const markedWindow = marked?.keepNewsFrom !== undefined && marked.at
      ? { from: marked.keepNewsFrom, to: Date.parse(marked.at) }
      : undefined;
    // Keep the News that Mark project seen just cleared. Older cards still fold at the end.
    const lastVisible = news.reduce((last, c, i) => (threadNew(c) || (markedWindow && threadInWindow(c, markedWindow)) ? i : last), -1);
    const folded = newsOpen ? 0 : Math.max(0, news.length - Math.max(NEWS_SHOWN, lastVisible + 1));
    news.slice(0, news.length - folded).forEach((c, i) => { if (i === n0) line(); add(c); });
    if (folded) {
      olderButton = inboxButton("Show " + folded + " older", "more");
      olderButton.onclick = () => {
        newsOpen = true;
        drawInbox({ id: news[news.length - folded].id, act: "card" });
      };
      slot.append(olderButton);
    } else if (num(a.more)) slot.append(textEl("div", "lnote", "+ " + num(a.more) + " older"));
  };
  // Closed, Handled keeps what is still live: a yes that can be cancelled, a card acted on here in
  // the last minute, and a thread with a card still open.
  const fresh = (id) => {
    const d = inboxDone.get(id);
    return !!d && Date.now() - d.at <= 60000;
  };
  // The handled, behind their toggle; what was done here in the last minute shows even closed.
  const drawHandledSection = () => {
    const handled = handledAll.filter((c) => !shown.has(c.id) && rootOf(c) === undefined);
    const handledIds = new Set(handled.map((c) => c.id));
    const doneHere = [...inboxDone.values()].filter((d) => d.cwd === a.cwd).map((d) => d.card).filter((c) => !shown.has(c.id) && !handledIds.has(c.id));
    const handledCards = newestFirst([...handled, ...doneHere]);
    // A proposal answered here keeps its minute as a receipt in front of them, visible like a card
    // acted on here even while the rest folds away.
    if (handledCards.length || receiptProposals.length) {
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
    for (const rec of receiptProposals) {
      rec.card.hidden = false;
      slot.append(rec.card);
    }
    const live = (c) => !!c.cancel || fresh(c.id) || (replies.get(c.id) || []).some((r) => r.status === "new" || !!r.cancel || fresh(r.id));
    // A yes made here follows the server: the line of its answer's state (waiting, running, done). A
    // cancel made here is on a new card, so a card answered elsewhere since says the server's line;
    // other lines (a dismiss, handled elsewhere) stay as said.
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
  };
  drawDecisionSection();
  slot = $("cardsSlot");
  drawNewsSection();
  drawHandledSection();
  // The focus the redraw took, handed back: the forms as they were, then the seen mark or the
  // older button that was replaced — or the list itself when neither is there any more.
  const restoreFocus = () => {
    restoreForms(nextFocus ?? focus, nextFocus ? undefined : { preventScroll: true });
    if (seenFocused) {
      if (seenButton) seenButton.focus({ preventScroll: true });
      else focusInboxList();
    }
    if (olderFocused && !nextFocus) {
      if (olderButton && !olderButton.disabled) olderButton.focus({ preventScroll: true });
      else focusInboxList();
    }
  };
  drawInboxAttention();
  observeInboxSize();
  measureNewsBodies();
  restoreFocus();
  // What was just answered keeps its receipt in view while the press's own refresh moves it into
  // Handled; after the follow the page is the reader's again, so a later poll does not scroll.
  const follow = [...inboxDone.entries()].find(([, d]) => d.followUntil !== undefined && d.followUntil > Date.now());
  if (follow) {
    const el = cardParts.get(follow[0])?.card;
    if (el && !el.hidden) el.scrollIntoView?.({ block: "nearest" });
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

/** What the all-clear line says when nothing is on: the loops exist but are off, or the starters invite the first one. */
function nothingWatchingWords(allJobs, allRules) {
  if (allJobs.length || allRules.length) return "Nothing needs you, and no loop here is on.";
  // The starters say how to begin, in the list or in the conversation's place: one way is enough.
  return offeredStarters().length ? "" : "Nothing is watching yet. Use + Watch for… to start a loop.";
}

/** Who watches, as a sentence start: the one loop's name, or a count of what watches — a fact that
 * grows only when the person adds a loop, not an unread count. */
function whoWatchesWords(jobs, rules) {
  if (jobs.length === 1 && !rules.length) return plain(str(jobs[0].label || jobs[0].name || jobs[0].id)) + " is watching";
  const counted = [jobs.length ? plural(jobs.length, "loop") : "", rules.length ? plural(rules.length, "rule") : ""];
  return counted.filter(Boolean).join(" and ") + (jobs.length + rules.length === 1 ? " is" : " are") + " watching";
}

/**
 * An inbox with nothing for the person says so in one line (#484): silence alone reads the same as
 * nothing set up or the wrong project. A card, a proposal, a failing or a paused note replaces it.
 * The proposals of other conversations wait in the inbox itself, so the needsSlot count covers
 * them; this conversation's own wait in its transcript and are counted from the listed proposals.
 */
function allClearWords() {
  const a = inboxAnswer;
  const r = railState();
  if (!a || !r || r.cwd !== a.cwd || loopFilter || !r.automation?.installed) return "";
  if ($("needsSlot").children.length || a.cards.length || num(a.more)) return "";
  if (!$("pausedNote").hidden || !$("failingNote").hidden) return "";
  if (proposalsHere.some((p) => !proposalCards.get(proposalKey(p))?.line)) return "";
  const listOf = (v) => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);
  const [allJobs, allRules] = [listOf(r.automation.jobs), listOf(r.automation.rules)];
  const jobs = allJobs.filter((j) => j.enabled);
  const rules = allRules.filter((x) => x.enabled);
  if (!jobs.length && !rules.length) return nothingWatchingWords(allJobs, allRules);
  const ahead = jobs.map((j) => Date.parse(j.next)).filter((at) => at > Date.now());
  return "Nothing needs you. " + whoWatchesWords(jobs, rules) + (ahead.length ? " · next " + clock(Math.min(...ahead)) : "") + ".";
}

function drawInboxAttention() {
  const said = allClearWords();
  $("allClear").hidden = !said;
  $("allClear").textContent = said;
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
  drawChatAttention();
}

/**
 * Chat names the strongest item waiting in the Inbox at every width (#479, #769).
 * News alone keeps the dot. The page stays where it opened (#452).
 */
function chatAttentionText() {
  const waiting = (inboxAnswer?.cards || []).filter((c) => c && c.kind === "decision" && !inboxDone.has(c.id));
  const risky = waiting.find(riskyApproval);
  if (risky) return (risky.question.command !== undefined ? "A risky command" : "A risky action")
    + " waits in Inbox ›";
  if (waiting.length) return "A decision waits in Inbox ›";
  if (proposalsElsewhere.length) return "A proposal waits in Inbox ›";
  const loop = failingHere[0];
  return loop ? plain(str(loop.label || loop.name || loop.id)) + " is failing — Inbox ›" : "";
}
function drawChatAttention() {
  const line = $("chatAttention");
  line.textContent = chatAttentionText();
  line.hidden = !line.textContent;
}

/** A run's transcript, read-only: the lines the server folded and redacted, as text. */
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

/** Posts a card's act at the press; the card then says what the server answered. */
function inboxPostFor(act, id, reason) {
  if (act === "claim") return inboxPost("/inbox/claim", { id, from: SESSION });
  if (act === "withdraw") return inboxPost("/inbox/cancel", { id });
  return inboxPost("/inbox/dismiss", reason ? { id, reason } : { id });
}

/** A cancel that came too late says why in the server's words: it started, or it ended. */
function inboxLateWords(r) {
  if (r.status !== 409 || !r.body || typeof r.body.error !== "string") return undefined;
  return plain(r.body.error[0].toUpperCase() + r.body.error.slice(1)) + ".";
}

/** The line a settled action draws, or undefined when the server did not settle it. */
function inboxSettledLine(r, act) {
  if (r.status === 200) return plain(str(r.body.line));
  const late = act === "withdraw" ? inboxLateWords(r) : undefined;
  if (late !== undefined) return late;
  if (r.status === 409 && (r.body.status === "claimed" || r.body.status === "dismissed")) return r.body.status === "claimed" ? "Already claimed." : "Already dismissed.";
  return undefined;
}

/** A settled card leaves the open forms, draws its line, and the keyboard keeps its place on it. */
function inboxSettledDone(c, act, r, settled, responseCwd, had) {
  const withdrawn = act === "withdraw" && r.status === 200;
  // The receipt is the answer to what was just pressed. It first draws in place, then the
  // refresh the press starts moves it into Handled, below the news — outside the viewport of a
  // long inbox, where the press reads as nothing happened. What you answer is what you look at
  // next, so for the moments the move takes, each draw keeps the receipt in view (nearest: one
  // already visible moves nothing). After them the page is the reader's again.
  inboxDone.set(c.id, { line: settled, at: Date.now(), card: c, cwd: responseCwd, claim: act === "claim" && r.status === 200, open: withdrawn, withdrawn, followUntil: Date.now() + 3000 });
  openForms.delete(c.id);
  drawInbox();
  if (had) restoreForms({ id: c.id, act: "line" });
  refreshList().catch(() => {});
  refresh().catch(() => {});
}

function inboxFailed(c, parts, act, r, responseCwd, had) {
  const notSent = "Not sent: " + plain(str(r.body && r.body.error)) + ". Try again.";
  if (act !== "withdraw") {
    // The card is answerable again with the line, across redraws, for a minute; its form as it was.
    inboxDone.set(c.id, { line: notSent, at: Date.now(), card: c, cwd: responseCwd, claim: false, open: true });
    drawInbox();
    restoreForms(had);
    return;
  }
  for (const b of parts.buttons) b.disabled = false;
  parts.stat.textContent = notSent;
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
    r = await inboxPostFor(act, id, reason);
  } finally {
    sending.delete(id);
  }
  const settled = inboxSettledLine(r, act);
  if (settled !== undefined) {
    inboxSettledDone(c, act, r, settled, responseCwd, had);
    return;
  }
  inboxFailed(c, parts, act, r, responseCwd, had);
}

/* clock: */
/** The calendar's words and the day arithmetic that sinceWords and clock share. */
const MONTH_WORDS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_WORDS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const dayNumber = (d) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000);
const hhmm = (d) => String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
/**
 * When sinceMs was, said from nowMs in this browser's time zone: "09:14", "yesterday 23:10",
 * "Mon 23:10", "Oct 28 23:10", "Oct 28 2025 23:10". nowMs is the server's clock (the answer's
 * asOf), so a phone whose own clock is wrong still says "yesterday" right. A copy of src/seen.ts
 * sinceWords; test/web-page.test.ts holds the two to the same words.
 */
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
/**
 * Every time the page shows, in one format: sinceWords for now and before, and for a time ahead
 * "09:14" today, "tomorrow 09:14", a weekday within the week, a date after that.
 */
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
/** With no cursor, what the server counts (src/seen.ts FIRST_WINDOW_MS): the last day. */
const FIRST_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * The window (from, to] a card is new in, from the answer's away summary alone; undefined without
 * one (the whole machine, or a run log that could not be read). The cards are listed entries
 * (GET /inbox sends `fresh`, src/page-server.ts), so a card in the window is one the server counts.
 * A Mark project seen action that succeeded here moves `from` at once, before the next answer.
 */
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
/** A card filed in the window: the server's own test (src/seen.ts awayFor). */
const isNew = (c, w) => {
  const at = Date.parse(c.createdAt);
  return at > w.from && at <= w.to;
};
/**
 * The line above the first new card of a group: its label, a hairline and the project's seen action.
 */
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
/** The selected project's bulk action and its project-scoped receipt or refusal. */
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
/** A Mark project seen action in flight, its refusal and its local cursor, by project. */
const seenState = new Map();
let seenLines = 0;
/**
 * Mark project seen moves the project cursor to the latest answer's time, for the terminal too. The findings
 * stay open (not handled) and the cards stay; only the lines go.
 */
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
/** A Clear in flight, its refusal and its last receipt, by project: module state, so a redraw keeps them. */
const clearState = new Map();
/**
 * Clear dismisses every new finding of the shown project except a question, as the terminal's
 * /inbox clear does: a question keeps waiting for its own answer, and the list re-reads after.
 */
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

/** A starter's Add on its way, and the line it was answered with, by name: module state, so a redraw keeps them. */
const starterBusy = new Set();
const starterLine = new Map();
let startersDrawn;
const STARTER_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The starters the last answer offered, the names checked: Add sends only one of these. */
function offeredStarters() {
  const list = inboxAnswer && Array.isArray(inboxAnswer.starters) ? inboxAnswer.starters : [];
  return list.filter((s) => s && typeof s === "object" && typeof s.name === "string" && STARTER_NAME.test(s.name));
}
/** A terminal holds this conversation and answers what is sent to it: the wizard must run there (O2). */
function terminalHolds() {
  const h = (state && state.holder) || {};
  return h.kind === "terminal" && h.mine !== true && h.delivers === true && h.piLoops !== false;
}

/** A row of the feed that is a message: yours, the model's answer or thinking, its work, a tool's result or a proposal. */
function saidRow(el) {
  const [base, kind = ""] = String(el.className).trim().split(/\s+/);
  return base === "row" && ["", "user", "tool", "work", "think", "proposal"].includes(kind);
}
/** Nothing said in this conversation yet: pi counts no message, and the feed holds no message row (errors and notices are the page's own). */
function conversationEmpty() {
  return !state.messageCount && ![...feed.children].some(saidRow);
}
/**
 * The starters' one element has two homes, moved between them as the ⋯ sheet moves its buttons:
 * the first-run section in the conversation's place while nothing is said in it, else the list's end.
 * In the section they go last: a phone's fold hides the section's end, and Describe your own… is
 * the one action its copy names — the cards are browsing and may scroll out, the doing may not.
 */
function placeStarters() {
  const first = $("firstRun"), slot = $("startersSlot");
  // Home hides the conversation, so there the starters are in the list, where home can show them.
  first.hidden = !(offeredStarters().length && conversationEmpty() && !atHome());
  if (!first.hidden && slot.parentElement !== first) first.append(slot);
  else if (first.hidden && slot.parentElement === first) $("lscroll").append(slot);
}

/** The starter cards, in the first-run section or last in the list. Drawn again only when what they say changes. */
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
  // In the first-run section, its own heading says this. In the list the cards are the whole of a
  // new project's inbox, and nothing said what the inbox is for: the one line of the feed's mental
  // model, while there are no loops yet to show it (starters are offered only then).
  if (!home) {
    slot.append(textEl("h3", "grp", "Start with a loop"));
    slot.append(textEl("div", "im", "When your loops find something or need you, it lands here."));
  }
  for (const s of list) {
    const card = document.createElement("section");
    card.className = "icard starter";
    card.dataset.starter = s.name;
    const head = document.createElement("div");
    head.className = "ih";
    head.append(textEl("b", "", s.name));
    card.append(head);
    card.append(textEl("p", "ib", str(s.line)));
    const acts = document.createElement("div");
    acts.className = "acts";
    if (held) {
      // The command Add would send, at report.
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
  // The cards never said the word, so there was no way to connect them with /recipe, its list
  // or the docs: the one line that makes the rest of the recipes findable.
  slot.append(textEl("div", "im", "These are packaged recipes — /recipe lists them all, the advanced ones included."));
}

/**
 * Add: the recipe wizard, run by this conversation's pi with the command a person may type here,
 * at report. Its questions are this page's dialogs. The prompt's return is the queueing, not the
 * install: the wizard then runs for minutes, so Add stays inert for the page session once the
 * prompt is accepted — a second press would send the whole handoff again (#782). Closing a dialog
 * installs nothing, and the retry is the reload, which offers the starter again. Once the loop
 * exists, the next answer offers no starters.
 */
async function addStarter(name) {
  if (starterBusy.has(name) || terminalHolds() || !offeredStarters().some((s) => s.name === name)) return;
  starterBusy.add(name);
  starterLine.delete(name);
  drawStarters();
  const r = await api("/prompt", { text: "/recipe add " + name + " --level report" });
  if (!r.success) {
    starterBusy.delete(name);
    starterLine.set(name, "Not added: " + plain(str(r.error)));
  } else {
    starterLine.set(name, "Asked in the conversation — answer its questions there.");
  }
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
  forgetProjectViews();
}
// Loops, Today and the notes follow the picker, as the inbox does (#473).
function forgetProjectViews() {
  $("lscroll").scrollTop = 0;
  $("convs").innerHTML = "";
  convRows.length = 0;
  inboxAnswer = undefined;
  railAnswer = undefined;
  activityAnswer = undefined;
  // A confirm or a note is about a row of the project left: none of them may act or speak under the next one.
  confirming.clear();
  stopping.clear();
  stopNote.clear();
  tuneNote.clear();
  wakeNote.clear();
  stateNote.clear();
  failingHere = [];
  // Proposals of other conversations are the project's left, until /watch answers for the next one.
  proposalsElsewhere = [];
  inboxProposals.clear();
  $("failingNote").hidden = true;
  $("failingNote").innerHTML = "";
  loopCounts = { loops: 0, rules: 0 };
  drawLoopsSummary();
  renderSidebar();
  drawStrip();
  drawInbox();
  drawStarters();
  if (state.automation) drawFrame(state);
  refreshRail().catch(() => {});
  refreshActivity().catch(() => {});
  refreshWatch().catch(() => {});
}
$("project").onchange = () => {
  const selected = $("project").value;
  if (selected) setListProject(selected);
  refreshList().catch(() => {});
};
/** The project the list shows: the open conversation's, or the one picked above it. */
const listedProject = () => (listAnswer && typeof listAnswer.cwd === "string" && listAnswer.cwd ? listAnswer.cwd : undefined);
/** A project's last folder, with Windows' separator as well as POSIX's (#456). */
function projectName(project) {
  return plain(str(project)).split(/[\\/]/).filter(Boolean).pop() || plain(str(project));
}
function projectParent(project) {
  return plain(str(project)).replace(/[\\/]+$/, "").replace(/[\\/][^\\/]*$/, "");
}
/**
 * A new conversation in the listed project: its pi is started by the server, which answers with
 * its address, /c/<id>/, and its id; or why it could not.
 */
async function startConversationIn(project) {
  const r = await inboxPost("/conversations/new", { cwd: project });
  const m = r.status === 200 && typeof r.body.url === "string" ? /^\/c\/([^/?#]+)\/$/.exec(r.body.url) : null;
  if (!m) return { error: plain(str(r.body && r.body.error) || "the server did not answer") };
  return { url: r.body.url, id: decodeURIComponent(m[1]) };
}
/** The project + New conversation and + Watch for… act in: the picker selection (#490). */
const creationProject = () => listSelection.cwd || listedProject() || cwd || undefined;
/** Goes to a new conversation with its own pi in `project`, at `hash`; other tabs stay where they are. */
function goToNewConversation(project, hash) {
  const name = projectName(project);
  const note = row("notice", "", "starting a new conversation in " + name + "…");
  startConversationIn(project)
    .then((r) => {
      if (r.url) location.assign(r.url + hash);
      else note.textContent = "No new conversation in " + name + ": " + r.error;
    })
    .catch(() => {});
}
/** Typed /clear and /new start a new session in place; + New conversation leaves this one as it is. */
$("newConv").onclick = () => goToNewConversation(creationProject(), "#chat");
/**
 * A watch is set up by the pi that reads the sentence, in its own project. Another project picked:
 * the sentence goes to a new conversation there, which opens with this box (#490).
 */
function watchFor() {
  const project = creationProject();
  // The rail's answer for the picked project says whether it is this one where the two paths are spelled apart.
  if (!project || !cwd || project === cwd || railAnswer?.own === true) return openWatch();
  goToNewConversation(project, "#watch");
}
function focusInboxList() {
  const list = $("lscroll");
  list.tabIndex = -1;
  list.focus({ preventScroll: true });
}

// The rail's Conversation is the way back to this conversation from home, even one with no row yet (#452).
$("railChat").onclick = () => {
  if (document.body.dataset.pane !== "chat") {
    if (history.pushState) history.pushState(null, "", "#chat");
    showPane("chat");
  }
  $("input").focus();
};

// The rail's Inbox is the way home from a conversation (#434), as the tab is on a phone.
$("railList").onclick = () => {
  if (document.body.dataset.pane !== "inbox") {
    if (history.pushState) history.pushState(null, "", "#inbox");
    showPane("inbox");
  }
  if ($("needsSlot").children.length || $("cardsSlot").children.length) focusInboxList();
  else moveFocus(focusAt, { preventScroll: true });
  $("lscroll").scrollTop = 0;
};

/**
 * The conversation's name in the header: what it was called, else what the list called it while
 * the list showed its project (another project's list does not have it, and must not take it away).
 */
let openTitle = "";
let shownOpen = false;
/** Check the inbox first so a conversation row cannot scroll past work that needs attention. */
function showOpenConversation() {
  if (shownOpen) return;
  const row = convRows.find((el) => el.dataset.conv === SESSION);
  if (!row) return;
  shownOpen = true;
  if (inboxAttention() || $("lscroll").scrollTop > 0 || convRows.includes(document.activeElement)) return;
  row.scrollIntoView?.({ block: "nearest" });
}
/** The first thing said in this conversation, which the list names it by once pi has written it. */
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

/**
 * What /state says beside the conversation: who answers what you send (the held line, by the same
 * rule the send notice follows), and whether pi-loops runs. The inbox is the cards above the list.
 */
// The Resume button of the upgrade's pause, the same in the held line and in the paused note.
function resumeButton() {
  const resume = document.createElement("button");
  resume.type = "button";
  resume.className = "sm";
  resume.textContent = "Resume pi-loops";
  resume.onclick = () => resumeFromPage(resume);
  return resume;
}

// The line above the composer: who answers what is typed. Only a pi with pi-loops in it hands a
// message to the terminal. One without answers it itself, beside the terminal, and the page says
// that instead of a promise it would not keep. The upgrade's pause: every loop and rule waits
// until no older pi-loops is seen here, or a person resumes (src/upgrade-hold.ts). A terminal
// says on its lease when a turn started; the page reads the file again when it ends.
function drawHeldLine(s, held, beside, hold) {
  const h = s.holder || {};
  const line = $("held");
  line.hidden = !held && !beside && !down && !hold;
  line.innerHTML = "";
  if (down) line.append(spanOf("", DOWN_LINE));
  else if (hold) line.append(spanOf("", "⏸"), spanOf("", plain(hold)), resumeButton());
  else if (held) line.append(spanOf("", "⌨"), spanOf("", HELD_LINE));
  if (held && h.turnSince && Number.isFinite(Date.parse(h.turnSince))) line.append(spanOf("", "· answering since " + clock(h.turnSince)));
  else if (beside) line.append(spanOf("", "⌨"), spanOf("", BESIDE_LINE));
  $("input").placeholder = held ? "Message (answered in your terminal)…" : PLACEHOLDER;
}

// What the paused note says: the lost connection first, then the upgrade's pause, then a pause
// the project set — with how to end it when the words are the ones for pi-loops not running.
function pausedWhy(paused, hold) {
  if (down) return DOWN_LINE + " Actions are off until it answers.";
  if (hold) return plain(hold);
  if (!paused) return "";
  return "Loops and checks are paused: " + plain(str(paused)) + (str(paused) === "pi-loops is not running" ? ". Start it with pi-loops start in a terminal." : "");
}

// The rail's pi-loops status and the paused note under it. Whether loops are paused is said for
// the project shown; the background process is the machine's. Loops that cannot run are said
// where the person looks first, the inbox, and not only in a line a phone hides outside Chat or
// Loops (#437): the upgrade's pause with its Resume, or pi-loops not running while a loop or
// rule here is on (the server says so only then). A lost connection is said there too, beside
// the buttons it turns off (#455).
function drawHostRail(s, hold) {
  const a = s.automation || {};
  const paused = railState()?.automation?.paused;
  const up = !down && !!a.installed && a.hostPid !== undefined && a.hostPid !== null;
  const host = $("sbHost");
  host.innerHTML = "";
  host.append(spanOf("st " + (up ? "up" : "down")), spanOf("", up ? "pi-loops running in the background" : down ? "reconnecting…" : paused ? "loops and checks are paused: " + plain(str(paused)) : "pi-loops is not running"));
  const note = $("pausedNote");
  const why = pausedWhy(paused, hold);
  note.hidden = !why;
  note.innerHTML = "";
  if (why) note.append(spanOf("", why));
  if (hold && !down) note.append(resumeButton());
}

function drawFrame(s) {
  const h = s.holder || {};
  const terminal = h.kind === "terminal" && h.mine !== true && h.delivers === true;
  const held = terminal && h.piLoops !== false;
  const beside = terminal && h.piLoops === false;
  const a0 = s.automation || {};
  const hold = !down && typeof a0.upgradeHold === "string" ? a0.upgradeHold : "";
  drawHeldLine(s, held, beside, hold);
  drawHostRail(s, hold);
  // Before the inbox's first answer its own draw says this; the first say decides the home (#434).
  if (inboxAnswer) drawInboxAttention();
  drawTitle();
  // Who holds the conversation decides whether a starter's Add runs here or names the terminal command.
  drawStarters();
}

/**
 * The loops here that are failing, by the server's rule (`failing` on a row: the scheduler's backoff
 * threshold, so one failed run is not here). A failing loop's findings stop, and an inbox with no
 * card read as all clear (#464): the inbox says it at its top, with the loop's last error, lights its
 * dot and the tab title, and leads to the loop's card. It goes with the next run that works.
 */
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
  // Only a change redraws the title: each draw sets or clears the installed page's badge.
  if (activityAnswer && was !== failingHere.length > 0) drawTabTitle(activityAnswer.attention);
}
/** A loop's card in Loops, opened: the Loops pane on a phone, the rail beside the inbox on a desk. */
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
  // Where the card opened is where the keyboard and a screen reader go next (#474).
  card.querySelector("summary")?.focus?.({ preventScroll: true });
}

/** The page's Resume pi-loops: `POST /resume`. A refusal (an older pi-loops still runs here) is said in the line. */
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

/**
 * The runs and rule results of the project the page shows over the last day, in the Loops pane:
 * one line closed, a list open. A run that carded is in the conversation as well; every
 * other one is only here. The same answer counts the tab title and decides the hidden tab's
 * notifications. It rides the eight-second poll, visible or not: a browser slows a hidden tab's
 * timers to about once a minute, and that is the delay a notification can have. All text goes in
 * with textContent, and every field is String()ed first: jobs.json is anybody's JSON.
 */
let activityAnswer;
const STRIP_KEY = "pi-loops-strip";
let stripOpen = remembered(STRIP_KEY, "closed") === "open";

async function refreshActivity() {
  const selection = listSelection;
  if (!TOKEN) await tokenReady;
  let body;
  try {
    const q = "?session=" + encodeURIComponent(SESSION) + (selection.cwd !== undefined ? "&cwd=" + encodeURIComponent(selection.cwd) : "");
    body = await fetch("/activity" + q, { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    return; // the status bar says pi-loops is not answering; the last strip stays
  }
  if (selection !== listSelection || !body || !Array.isArray(body.items)) return;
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


/** The state and spend of today, not counts. */
function stripSummary(items) {
  const today = items.filter((i) => sameDay(i.finishedAt));
  const latest = new Map();
  for (const i of today) {
    if (i.stopped) continue;
    const name = (i.kind === "rule" ? "rule " : "") + sourceName(i);
    if (!latest.has(name) || Date.parse(i.finishedAt) > Date.parse(latest.get(name).finishedAt)) latest.set(name, i);
  }
  const failures = [...latest].filter(([, i]) => i.ok === false).sort((a, b) => Date.parse(b[1].finishedAt) - Date.parse(a[1].finishedAt)).map(([name]) => name);
  // A loop that failed today and ran fine since: the line says "now", and its red row stays in the list.
  const recovered = today.some((i) => !i.stopped && i.ok === false && !failures.includes((i.kind === "rule" ? "rule " : "") + sourceName(i)));
  return { failures, recovered, costUsd: today.reduce((sum, i) => sum + num(i.costUsd), 0) };
}

/** A run's or a rule's name as the strip's row draws it: text, never markup. */
function sourceName(i) {
  const src = i.source || {};
  return plain(str(src.label || src.name || src.id)) + (src.gone ? " (removed)" : "");
}

/** Distinct names of what failed, in the order given, three at most. */
function failedNames(failures) {
  return failures.slice(0, 3).join(", ") + (failures.length > 3 ? " +" + (failures.length - 3) + " more" : "");
}

/** The state and spend of today, not counts. */
function todayWords(a) {
  const sum = stripSummary(a.items);
  if (!a.items.some((i) => sameDay(i.finishedAt))) return ["Nothing ran today yet."];
  const cut = num(a.more) > 0 && sameDay(a.items[a.items.length - 1].finishedAt);
  return ["$" + sum.costUsd.toFixed(2) + (cut ? "+" : "")];
}

/** One row of the open strip, in words. */
// A rule's line: its outcome, and its text when it matched.
function ruleLine(i, name) {
  const bits = [];
  bits.push(i.ok === false ? "check failed: " + plain(str(i.error)) : "matched" + (num(i.findings) ? " · in inbox" : "") + (i.inChat ? " · in chat" : ""));
  if (i.ok !== false && i.text) bits.push(plain(str(i.text)));
  return { mark: i.ok === false ? "✗" : "◆", text: "rule " + name + " · " + bits.join(" · ") };
}

// A run's bits: what stopped or ended it, then what it cost. A stop with a reason says it, as
// /cron runs does: the daily budget's names the cap (#422). A bare "aborted" is a quit or a
// restart, which has nothing more to say.
// The first bit: how it ended. A stop with a reason says it, as /cron runs does: the daily
// budget's names the cap (#422). A bare "aborted" is a quit or a restart, which has nothing more to say.
function endBit(i) {
  const why = str(i.error);
  if (i.stopped) {
    if (i.stoppedBy === "person") return "stopped by you";
    if (why && why !== "aborted") return plain(/^stopped\b/.test(why) ? why : "stopped: " + why);
    return "stopped";
  }
  if (i.ok === false) return plain(str(i.error || "failed"));
  return plural(num(i.findings), "finding");
}

function runDetails(i) {
  const bits = [];
  if (i.warning) bits.push("! " + plain(str(i.warning)));
  if (num(i.seconds)) bits.push(num(i.seconds) + "s");
  if (num(i.costUsd)) bits.push("$" + num(i.costUsd).toFixed(3));
  // Only a card this conversation got is in the chat on the screen (src/run-card.ts runCardsHere).
  if (i.inChat === true) bits.push("in chat");
  return bits;
}

function activityLine(i) {
  const name = sourceName(i);
  if (i.kind === "rule") return ruleLine(i, name);
  const bits = [endBit(i), ...runDetails(i)];
  return { mark: i.stopped ? "■" : i.ok === false ? "✗" : "✓", text: name + " · " + bits.join(" · ") };
}

/** The Loops pane's today line, drawn again. */
function drawStrip() {
  drawStripInto($("activitySlot"));
}

let inboxNavigationRevision = 0;
// Open the inbox on another project, with a way back when its list never comes.
async function switchInboxProject(project, navigationIsCurrent, updateSelection) {
  const projectsReady = await refreshList();
  if (!navigationIsCurrent()) return false;
  if (!projectsReady || !listAnswer?.projects?.some((p) => p.cwd === project)) { focusInboxList(); return false; }
  const previous = listSelection.cwd;
  setListProject(project);
  updateSelection();
  const projectReady = await refreshList();
  if (!navigationIsCurrent()) return false;
  if (!projectReady && inboxAnswer?.cwd !== project) {
    setListProject(previous);
    updateSelection();
    await refreshList();
    if (navigationIsCurrent()) focusInboxList();
    return false;
  }
  return true;
}

// The card of a finding, opening the section it hides in when it has one.
function revealInboxCard(id) {
  const listed = () => [inboxAnswer?.cards, inboxAnswer?.handled].some((cards) => Array.isArray(cards) && cards.some((c) => c?.id === id));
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
  return card;
}

async function openInboxFinding(id, project) {
  const revision = ++inboxNavigationRevision;
  const currentProject = listSelection.cwd ?? listedProject();
  const differentProject = typeof project === "string" && project !== currentProject;
  showPane("inbox");
  let selection = listSelection;
  const navigationIsCurrent = () => revision === inboxNavigationRevision && selection === listSelection && document.body.dataset.pane === "inbox";
  const updateSelection = () => { selection = listSelection; };
  const listed = () => [inboxAnswer?.cards, inboxAnswer?.handled].some((cards) => Array.isArray(cards) && cards.some((c) => c?.id === id));
  if (differentProject && project) {
    const switched = await switchInboxProject(project, navigationIsCurrent, updateSelection);
    if (!switched) return;
  } else if (!inboxAnswer) await refreshList();
  else if (!cardParts.has(id) && !listed()) await refreshInbox();
  if (!navigationIsCurrent()) return;
  const card = revealInboxCard(id);
  if (!card || card.hidden) return focusInboxList();
  card.tabIndex = -1;
  card.focus({ preventScroll: true });
  card.scrollIntoView?.({ block: "nearest" });
}

/** The strip's summary span: the day line, then what went wrong or that all is well. */
function stripSummaryLine(a, sum, today) {
  const summary = textEl("span", "strip-summary", today);
  // The daily budget stops runs as stopped, not failed, so a held day has no failure to name: the
  // answer's attention.budget is the one sign of it, and the line says it instead of "all ok" (#422).
  const paused = !!a.attention?.budget;
  if (today !== "Nothing ran today yet.") {
    if (sum.failures.length) summary.append(textEl("span", "bad", " · " + failedNames(sum.failures) + " failed"));
    else if (!paused) summary.append(textEl("span", "", " · all ok" + (sum.recovered ? " now" : "")));
  }
  if (paused) summary.append(textEl("span", "bad", " · dispatching is paused until tomorrow"));
  return summary;
}

/** One activity row of the strip's list; `focused` when it held the focus before the redraw. */
function stripListItem(i, a, focusedActivityId) {
  const li = document.createElement("li");
  li.className = "act" + (i.ok === false && !i.stopped ? " bad" : "");
  const line = activityLine(i);
  li.append(textEl("span", "when", clock(i.finishedAt)), textEl("span", "mark", line.mark), textEl("span", "t", line.text));
  li.title = line.text;
  let focused = false;
  const ids = Array.isArray(i.inboxIds) ? i.inboxIds : [];
  if (ids.length) {
    // A rule's result is a card in the inbox: the row takes you there (the Inbox pane on a phone).
    li.dataset.inb = str(ids[0]);
    li.dataset.activityId = str(i.id);
    if (li.dataset.activityId === focusedActivityId) focused = true;
    li.tabIndex = 0;
    li.setAttribute("role", "link");
    const go = () => openInboxFinding(li.dataset.inb, a.cwd).catch(() => {});
    li.addEventListener("click", go);
    li.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
  }
  return { li, focused };
}

// Keep a separate row for every link so a card stays reachable by keyboard after a refresh.
function groupableFailure(item) {
  return item.kind === "run" && item.ok === false && !item.stopped && !item.inboxIds?.length
    && typeof item.source?.id === "string" && item.source.id && typeof item.error === "string" && item.error;
}

function activityGroups(items) {
  const groups = [];
  let previous;
  for (const item of items) {
    const failed = groupableFailure(item);
    if (failed && previous && previous.source.id === item.source.id && previous.error === item.error) {
      groups[groups.length - 1].push(item);
    } else groups.push([item]);
    previous = failed ? item : undefined;
  }
  return groups;
}

function failureGroup(runs) {
  const first = runs[0];
  const row = document.createElement("li");
  row.className = "act bad";
  const label = sourceName(first) + " ×" + runs.length + " · " + endBit(first);
  const body = textEl("span", "t", label);
  for (const run of runs) {
    const details = [clock(run.finishedAt), ...runDetails(run)];
    body.append(textEl("span", "run-detail", details.join(" · ")));
  }
  row.append(textEl("span", "mark", "✗"), body);
  return row;
}

/** Keep scroll and keyboard focus when the activity list refreshes. */
function drawStripList(slot, a, focusedActivityId, oldScrollTop) {
  const list = document.createElement("ul");
  list.setAttribute("role", "list");
  let focusedLi;
  for (const runs of activityGroups(a.items)) {
    if (runs.length > 1) {
      list.append(failureGroup(runs));
      continue;
    }
    const { li, focused } = stripListItem(runs[0], a, focusedActivityId);
    if (focused) focusedLi = li;
    list.append(li);
  }
  if (num(a.more)) list.append(textEl("li", "act dim", "… " + num(a.more) + " more in the last day"));
  slot.append(list);
  list.scrollTop = oldScrollTop;
  return focusedLi;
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
  head.append(stripSummaryLine(a, sum, today));
  // With nothing in the last day there is no list to open: the line is only the line.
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
  const focusedLi = drawStripList(slot, a, focusedActivityId, oldScrollTop);
  (focusedLi ?? focusTarget)?.focus({ preventScroll: true });
}

/**
 * The tab title: "• pi-loops" while the project shown has a new decision or news, or a
 * loop here that is failing, else "pi-loops". A dot, never a count (PRODUCT.md principle 6); an
 * installed page wears a plain badge.
 */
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

/**
 * Notifications, off until asked for from the menu, and fired only while this tab is hidden: a new
 * decision anywhere on the machine. Each is a key kept in localStorage (at most 200), so it fires
 * once, in one tab (the tag), and never for what was there when the page loaded.
 */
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
    known = []; // a value this page did not write
  }
  if (!Array.isArray(known)) known = [];
  const fresh = notifyKeys(att).filter((k) => !known.includes(k.key));
  // The first answer after a load only learns what is already there.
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
    // A browser that lists the API and refuses it (a phone outside an installed page): nothing to show.
  }
}

/** The menu's switch for notifications, which says why when this browser cannot have them. */
function drawNotifyToggle() {
  const b = $("notifyMe");
  if (!window.isSecureContext || typeof Notification !== "function") {
    b.textContent = "Notifications need https or localhost";
    b.disabled = true;
    return;
  }
  if (Notification.permission === "denied") {
    // The browser hides the way back in site settings few people can find; the dead end says it,
    // as the insecure-context state says what it needs in the same breath.
    b.textContent = "Notifications are blocked for this site — allow them in the browser's site settings";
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
    // Asked only from this click: a browser refuses a request no person made.
    const p = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    notifyOn = p === "granted";
  }
  remember(NOTIFY_KEY, notifyOn ? "on" : "off");
  drawNotifyToggle();
});
drawNotifyToggle();

/** Which pane shows: the address says; with no word from it, the conversation. The page never moves by itself (#452). */
const PANES = { inbox: $("tabInbox"), chat: $("tabChat"), loops: $("tabLoops") };
let savedInboxPosition;
/** Where the inbox was, kept for the phone's way back to it. */
function saveInboxPlace() {
  const list = $("lscroll");
  savedInboxPosition = { selection: listSelection, scrollTop: list.scrollTop, cards: visibleInboxCards(list) };
}

/** The inbox as it was left, when the selection is still the one that was left. */
function restoreInboxPlace() {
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

/** The list's project filter dropped, as going to a conversation's Chat means. */
function dropListProject() {
  setListProject(undefined);
  refreshList().catch(() => {});
}

/** The composer's height and the feed's bottom, taken again once Chat shows. */
function rescrollChat() {
  autoGrow();
  if (atBottom) feed.scrollTop = feed.scrollHeight;
}

function showPane(pane) {
  // No pane named: the conversation, where a first run's starters are (#435).
  const p = PANES[pane] ? pane : "chat";
  // Inside a conversation the rail beside it shows its own project's loops (#473).
  if (p === "chat" && listSelection.cwd !== undefined) dropListProject();
  const previous = document.body.dataset.pane;
  const switchingOnPhone = previous !== p && phone();
  if (switchingOnPhone && previous === "inbox") saveInboxPlace();
  document.body.dataset.pane = p;
  // One loop's findings is a look from its count, not a mode: leaving home ends it.
  if (p !== "inbox" && loopFilter) { loopFilter = undefined; drawInbox(); }
  for (const [k, el] of Object.entries(PANES)) el.className = k === p ? "on" : "";
  // The rail's Inbox is lit at home only: in a conversation its dot alone says something waits.
  $("railList").classList.toggle("on", p === "inbox");
  $("railChat").classList.toggle("on", p === "chat");
  drawStarters();
  applyPanelHere();
  if (switchingOnPhone && previous && p === "inbox") restoreInboxPlace();
  // A pane that was display:none measured nothing: the composer's height and the feed's bottom are taken again once Chat shows.
  if (p === "chat") rescrollChat();
}
/** What a tab at the bottom does: the pane, kept in the address so Back returns. */
function goToPane(k) {
  // pushState, not the hash itself: #loops is also the loops rail's id, and a browser scrolls to it.
  const samePane = document.body.dataset.pane === k;
  if (history.pushState && !samePane) history.pushState(null, "", "#" + k);
  showPane(k);
  if (samePane && k === "inbox") $("lscroll").scrollTop = 0;
}
for (const [k, el] of Object.entries(PANES)) {
  el.onclick = (e) => {
    e.preventDefault();
    goToPane(k);
  };
}
$("chatAttention").onclick = () => goToPane("inbox");
// A page opens on the conversation, where a first run shows what a loop is. It stays there: the Inbox
// dot says that something new waits at home (#452).
// + Watch for… in another project lands here once: the box opens, and the address names the pane it shows.
const watchOnArrival = location.hash === "#watch";
if (watchOnArrival) history.replaceState(null, "", "/c/" + SESSION + "/#chat");
showPane(watchOnArrival ? "chat" : (location.hash || "").slice(1));
if (window.addEventListener) window.addEventListener("popstate", () => { showPane((location.hash || "").slice(1)); });

/**
 * The sentence is a chat message ('Watch for: …'), queued and cancellable like any other. The model
 * answers it with cron_create or new_trigger, which write a proposal: the job or the rule, waiting
 * for the person (design 2.5). The page draws each proposal of this conversation from GET /watch as
 * a card, in the box when the sentence that made it is being read there, else in the transcript;
 * its buttons post to /watch/answer, and the answer turns the card into a receipt. Nothing here
 * reads the sentence back into a prompt.
 */
const WATCH_EXAMPLES = [
  "Every morning at 9, read TODO.md and tell me about new unchecked items",
  "When ~/build.done appears, run cargo test and show me the result",
  "每 30 分钟看一下 CI，红了告诉我",
];
/** How long the modal waits for a plan or the end of the turn before it says pi did not answer. */
const WATCH_ANSWER_MS = 90000;
const WATCH_TIME = /\d\s*(?:am|pm|m|min|minutes?|h|hours?|s|secs?|seconds?|d|days?|分钟|小时|秒|天|点)\b|\b(?:every|each|daily|nightly|hourly|weekly|biweekly|fortnightly|monthly|quarterly|yearly|annually|(?:morning|afternoon|evening|night)s?|noon|midnight|tomorrow|tonight|today|at\s+(?:\d|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon|midnight)|@(?:hourly|daily|weekly|monthly)|in\s+(?:\d|an?\s+(?:hour|minute|day|week)|a\s+(?:few|couple\s+of)\s+(?:minutes|hours|days|weeks))|(?:next|this)\s+(?:week|month|quarter|year|weekend|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|(?:once|twice)\s+a\s+(?:day|week|month)|(?:mon|tue|wed|thu|fri|sat|sun)s?|(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?|weekdays?|weeknights?|weekends?)\b|每|天|点|小时|分钟|周|明天|今晚|晚上|早上|下午|中午|凌晨|季度|(?:^|\s)(?:[\d*\/,-]+\s+){4}[\d*\/,-]+(?:\s|$)/i;
const WATCH_WAIT = /\b(?:when|whenever|if|once|until|as soon as|after|appears?|exists?|changes?|fails?|gets?|arrives?|merge[sd]?|finish(?:es|ed)?|lands?)\b|当|如果|一旦|等|出现|存在|变|红|失败|完成|合并/i;
/** No time word and no wait word: a thing to do now, not a watch. Generous on purpose: a doubt goes to the model. */
function readsLikeNow(sentence) {
  const s = String(sentence || "");
  return !WATCH_TIME.test(s) && !WATCH_WAIT.test(s);
}
/** The proposals of this conversation that GET /watch listed last. */
let proposalsHere = [];
/**
 * The proposals of other conversations in the inbox's project (#465), and their cards by key: a
 * proposal waits for a person as a decision does, so the inbox lists it under Needs you. This
 * conversation's own stay in its transcript, so no proposal has two cards that wait. An answered
 * card stays a minute as its receipt; the answer's receipt goes to the conversation that proposed it.
 */
let proposalsElsewhere = [];
const inboxProposals = new Map();
const PROPOSAL_RECEIPT_MS = 60000;
/** An Answer click whose card has not landed stands this long: the clocks differ by seconds, not minutes. */
const PROPOSAL_NAV_MS = 10_000;
let pendingProposalNav;
function fulfillProposalNav() {
  if (!pendingProposalNav) return;
  const { key, until } = pendingProposalNav;
  const landed = proposalCards.has(key) || inboxProposals.has(key);
  if (!landed && until >= Date.now()) return;
  pendingProposalNav = undefined;
  if (landed) showProposal(key);
}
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
  // The draw that asked for these recs appends them before the timeout fires, so the navigation
  // scrolls to a card that is in the document.
  if (pendingProposalNav && (inboxProposals.has(pendingProposalNav.key) || proposalCards.has(pendingProposalNav.key))) setTimeout(fulfillProposalNav, 0);
  return [...inboxProposals.values()].sort((x, y) => Date.parse(str(y.p.at)) - Date.parse(str(x.p.at)));
}
/** A Loops row's Answer: the proposal's card, in the conversation or in the inbox, in view. */
function showProposal(key) {
  // The rail learns the row from /automation and the card from /watch, on their own clocks: a
  // click can land before either list knows the proposal. Doing nothing would say the button is
  // broken, and one look again is still too early when the proposal itself is not written yet —
  // so the click stands for a few seconds, and the materialization that finds the card navigates.
  const here = proposalCards.get(key);
  const there = inboxProposals.get(key);
  const pane = here ? "chat" : there ? "inbox" : undefined;
  if (!pane) {
    pendingProposalNav = { key, until: Date.now() + PROPOSAL_NAV_MS };
    refreshWatch().catch(() => {});
    return;
  }
  pendingProposalNav = undefined;
  if (document.body.dataset.pane !== pane) {
    if (history.pushState) history.pushState(null, "", "#" + pane);
    showPane(pane);
  }
  const card = (here || there).card;
  if (here?.modal && !watchDialog().open) watchToFeed(here);
  if (card.scrollIntoView) card.scrollIntoView({ block: "center" });
}
/**
 * Every proposal card drawn, by kind and id: the card, the transcript row it is in (or whether it
 * is in the box), and, once it was answered here, the line it shows as a receipt until a reload.
 */
const proposalCards = new Map();
/** Ties each note under Other… to its button (aria-describedby). */
let watchNoteSeq = 0;
/** Set once the transcript is drawn: a card drawn before it would land above the conversation. */
let historyDrawn = false;
/**
 * The sentence being read: when it was sent, which proposals were there then, and what pi said
 * back, so a turn with no plan can show its reply.
 */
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
  const where = cwd ? ", in " + projectName(cwd) + "," : "";
  $("watchHow").textContent = "pi reads this in this conversation" + where
    + " and shows you the watch it would set up. Nothing runs until you say yes.";
  if (prefill !== undefined) $("watchText").value = prefill;
  // The now card or the needs-more card goes. A proposal's card is never here while the box is
  // closed: closing the box moved it into the conversation.
  watchBoxClosed();
  $("watchCards").innerHTML = "";
  watchSay("");
  if (!dlg.open) dlg.showModal();
  $("watchText").focus();
}
/** With a plan in the box, its first option is the one button to press, and the examples and the line above them have done their job. */
function watchPlanShown(shown) {
  $("watchEx").hidden = shown;
  $("watchHow").hidden = shown;
  $("watchRead").className = shown ? "" : "primary";
}
/** The "now" card: nothing is sent, and the box stays. */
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
/** A turn that ended with no plan: pi's reply, and the box kept for the next try. */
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
  // Drawn at once only when it is next, as the composer does; pi's echo draws it otherwise.
  if (!busy && !(state.requests || []).length) {
    row("user", "you", shown);
    drewLocally.push(shown);
    if (drewLocally.length > 20) drewLocally.shift();
  }
  lastReply = "";
  // 'turn' is set when pi echoes this very message: a sentence queued behind a busy turn must not
  // take the earlier turn's end, and its reply, for its own. 'known' is what was proposed before:
  // the box shows only a proposal that appears after the sentence was sent.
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
/** The turn that read the sentence is over: with no plan, pi's reply is the answer. */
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
/** The create tool's result, live: it wrote a proposal, so its card is fetched now and not at the next timer. */
function watchResult(message) {
  const d = message.details || {};
  if (message.isError || d.proposed !== true) return;
  if (watchReading) {
    watchReading.gotPlan = true;
    clearTimeout(watchReading.timer);
  }
  refreshWatch().catch(() => {});
}
/** GET /watch: the proposals of every conversation, of which this page draws its own. */
async function refreshWatch() {
  if (!TOKEN) await tokenReady;
  let body;
  const selection = listSelection;
  // Scoped as the inbox is: each card says whether its watch is in the inbox's project.
  const q = "?session=" + encodeURIComponent(SESSION) + (selection.cwd !== undefined ? "&cwd=" + encodeURIComponent(selection.cwd) : "");
  try {
    body = await fetch("/watch" + q, { headers: { "x-pi-web-token": TOKEN } }).then((r) => r.json());
  } catch (e) {
    return; // the list says the server is not answering; the cards drawn stay
  }
  if (!body || !Array.isArray(body.proposals)) return;
  const valid = body.proposals.filter((p) => p && typeof p === "object" && (p.kind === "schedule" || p.kind === "rule") && typeof p.id === "string");
  proposalsHere = valid.filter((p) => p.session === SESSION);
  // An answer asked before the picker last changed is for a project not shown now: it is not drawn.
  if (selection === listSelection) {
    const elsewhere = valid.filter((p) => p.session !== SESSION && p.here === true);
    const was = proposalsElsewhere.map(proposalKey).join(" ");
    proposalsElsewhere = elsewhere;
    for (const p of elsewhere) {
      if (inboxProposals.has(proposalKey(p))) proposalFresh(inboxProposals.get(proposalKey(p)), p);
    }
    if (inboxAnswer && was !== elsewhere.map(proposalKey).join(" ")) drawInbox();
  }
  const keys = new Set(valid.map(proposalKey));
  const changed = keys.size !== proposedKeys.size || [...keys].some((k) => !proposedKeys.has(k));
  proposedKeys = keys;
  drawProposals();
  if (changed) renderSidebar();
}
/**
 * A card for each proposal listed and not drawn yet: in the box when it appeared while the box
 * reads a sentence, else in the transcript. A card that still waits and is no longer listed was
 * answered elsewhere, and goes; a receipt answered here stays.
 */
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
    if (proposalCards.has(key)) { proposalFresh(proposalCards.get(key), p); continue; }
    const rec = { p, card: undefined, row: undefined, modal: false, line: "", posting: false, stat: undefined, buttons: [], acts: [] };
    rec.card = proposalCardEl(rec);
    proposalCards.set(key, rec);
    if (watchReading && !watchReading.known.has(key) && watchDialog().open) watchToBox(rec);
    else watchToFeed(rec);
  }
}
/**
 * The card of one proposal, in the inbox question's grammar: the flag, the headline, its age, the
 * rows the server drew from the record (src/watch-plan.ts proposalCard) with the next run in the
 * page's clock words after the first row, the first option as the one primary button, Other… for the
 * rest with one consequence line under each, and Cancel. Every fact is drawn as text.
 */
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
  (Array.isArray(p.rows) ? p.rows : []).forEach((r, i) => {
    if (!Array.isArray(r)) return;
    dl.append(textEl("dt", "", r[0]));
    const dd = textEl("dd", r[0] === "Careful" ? "bad" : "", r[1]);
    dl.append(dd);
    if (i === 0) {
      rec.whenDd = dd;
      rec.whenBase = str(r[1]);
    }
  });
  proposalNext(rec);
  const options = (Array.isArray(p.options) ? p.options : []).map(str);
  const sets = options.filter((o) => o !== "Cancel");
  const acts = document.createElement("div");
  acts.className = "acts";
  const others = document.createElement("div");
  others.className = "acts others";
  others.hidden = true;
  const made = [];
  const button = (label, value, primary) => {
    const b = inboxButton(label, "watch", primary);
    b.onclick = () => { watchAnswer(rec, value).catch(() => {}); };
    made.push(b);
    return b;
  };
  const notes = p.notes && typeof p.notes === "object" ? p.notes : {};
  if (sets.length) acts.append(button(sets[0], sets[0], true));
  if (sets.length > 1) {
    const other = inboxButton("Other…", "other");
    other.onclick = () => { others.hidden = !others.hidden; };
    made.push(other);
    acts.append(other);
    for (const o of sets.slice(1)) {
      const choice = document.createElement("div");
      choice.className = "choice";
      const b = button(o, o, false);
      choice.append(b);
      const note = Object.prototype.hasOwnProperty.call(notes, o) ? str(notes[o]) : "";
      if (note) {
        const n = textEl("div", "choice-note", note);
        n.id = "watch-note-" + ++watchNoteSeq;
        b.setAttribute("aria-describedby", n.id);
        choice.append(n);
      }
      others.append(choice);
    }
  }
  acts.append(button("Cancel", "Cancel", false));
  const stat = textEl("div", "cstat", "");
  stat.setAttribute("role", "status");
  card.append(head, dl, acts, others, stat);
  rec.stat = stat;
  rec.acts = [acts, others];
  rec.buttons = made;
  return card;
}
/**
 * The next run after the card's first row (src/watch-plan.ts ProposalCard nextAt), in the page's
 * clock words; none once it is past, until GET /watch says the one after.
 */
function proposalNext(rec) {
  if (!rec.whenDd) return;
  const at = Date.parse(str(rec.p.nextAt));
  rec.whenDd.textContent = plain(rec.whenBase + (at > Date.now() ? " · next " + clock(at) : ""));
}
/**
 * A card still waiting takes each listing's When row and next run, so its words hold past midnight and
 * past a slot, and a once that is past says its time again (src/watch-plan.ts planCard).
 */
function proposalFresh(rec, p) {
  if (rec.line || rec.posting) return;
  rec.p = { ...rec.p, nextAt: p.nextAt };
  if (Array.isArray(p.rows) && Array.isArray(p.rows[0])) rec.whenBase = str(p.rows[0][1]);
  proposalNext(rec);
}
/** One answer per card: the buttons wait for the server, which applies the first answer from any surface. */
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
  const line =
    o.outcome === "set" ? plain(str(o.receipt) || str(o.line))
      : o.outcome === "cancelled" ? "Cancelled. Nothing runs." : plain(str(o.line));
  watchSettle(rec, line, o.outcome === "set");
}
/**
 * The card becomes its receipt: the rows stay as text, the buttons go, one status line says what
 * became of it. In the box, the box closes and the composer is free again.
 */
function watchSettle(rec, line, created) {
  rec.line = line;
  rec.settledAt = Date.now();
  for (const el of rec.acts) el.remove();
  rec.stat.textContent = line;
  rec.card.classList.add("done");
  // The panel changes now, not at the next timer, which a hidden tab never reaches: a watch set
  // up joins it, a cancelled one must not wait there as a ghost whose Answer errors. A reload
  // reads them all anyway. The starters and the inbox count change only when one was set up, and
  // its sentence is spent: left in the box it reads as an invitation to read it again, into the
  // duplicate's error. A cancel or a failure keeps it, to reword.
  refresh().catch(() => {});
  if (created) {
    $("watchText").value = "";
    refreshInbox().catch(() => {});
  }
  if (rec.modal && watchDialog().open) {
    $("watchClose").onclick();
    $("input").focus();
  }
}
/** Put a card into the box, as the plan the sentence asked for. */
function watchToBox(rec) {
  clearTimeout(watchReading.timer);
  watchReading = undefined;
  watchSay("");
  rec.modal = true;
  $("watchCards").append(rec.card);
  watchPlanShown(true);
  // What the card says comes before its buttons: scrolled to the top of the box, on a short screen too.
  if (rec.card.scrollIntoView) rec.card.scrollIntoView({ block: "start" });
}
/** Put a card into the transcript, as its one copy there. */
function watchToFeed(rec) {
  rec.modal = false;
  rec.row = row("proposal", "", "").parentElement;
  rec.row.append(rec.card);
  scroll();
}
/** The box closed, or reads another sentence: a card in it goes into the conversation, so nothing is lost. */
function watchBoxClosed() {
  for (const rec of proposalCards.values()) if (rec.modal) watchToFeed(rec);
}
/** The transcript was drawn again: every card of this conversation that was in it goes back, after it; another conversation's are forgotten. */
function watchRedrawn() {
  for (const [key, rec] of proposalCards) {
    if (rec.p.session !== SESSION) proposalCards.delete(key);
    else if (!rec.modal) watchToFeed(rec);
  }
}
$("watchFor").onclick = watchFor;
$("firstRunWatch").onclick = watchFor;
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
  // After the first state, so the box names this conversation's project.
  if (watchOnArrival) openWatch();
  // Only what happened after the transcript we just replayed. The server numbers every event and
  // told us which number that was, so this is exact: a turn that is running right now keeps
  // streaming into the page instead of being dropped for being too early.
  seen = hist.seq ?? 0;
  epoch = hist.epoch;

  /**
   * The poll is the heartbeat.
   *
   * Everything else here reacts to events, which is no use at all when the events are what stopped
   * arriving — and they do: a server restarted under an open page, a stream the browser dropped
   * while the tab was in the background, a proxy that closed it quietly. The page went on looking
   * alive, drawing what you typed and never showing an answer, until somebody thought to reload it.
   * /state carries the same two numbers the stream does, so a page that is behind can see that it
   * is behind. Twice in a row, because one poll can simply overtake an event in flight.
   */
  checkStream = (s) => {
    // A reload ends by refreshing, and a refresh polls: without this the two call each other.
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

  /*
   * One stream per tab, and only while the tab is looked at.
   *
   * A browser gives one address six connections, and every open tab used to hold one of them for
   * its event stream — so the sixth tab, or a few forgotten behind the first, left nothing for the
   * request that sends what you typed: the fetch queued, neither succeeding nor failing, the bubble
   * drawn and the message never sent (#14). A tab in the background does not need to hear events as
   * they happen: it closes its stream after a moment, and when it is looked at again it opens a new
   * one and polls, and the seq/epoch check above reloads whatever it missed. The pi process behind
   * this page is not involved either way; it runs, and its jobs run, whether anyone is listening.
   */
  let es, opening = false;
  /*
   * The stream's address carries a key minted for it, good for the browser's own reconnects for ten
   * minutes. A browser gives up on a stream the server refused, which is what an old key gets: then
   * this starts again with a new one.
   */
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
      // The stream broke: ask now whether pi-loops still answers, not at the next poll.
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
      // Not at once: switching tabs and back should not cost a reconnect and a reload.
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
