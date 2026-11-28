// Pure helpers for error reports (IBP's shared event format, see the meta
// repo's docs/error-reporting.md). Loaded as a classic script by the
// background script and the content script (globals), and by Node's test
// runner (module.exports). The background script sends each report to the
// IBP server's POST /api/client-errors; content scripts pass theirs to it.

const REPORT_APP = "book-portal-extension";
// The server refuses a body over 16 KiB (413); stay under it.
const REPORT_MAX_BYTES = 16000;
const REPORT_MAX_MSG = 500;
const REPORT_MAX_EXC = 8000;
// A text field in data (the IBP server's refusal detail, say).
const REPORT_MAX_DETAIL = 300;

// Anything that looks like a token, key or password, replaced in every
// report: an Authorization value, a Healthchecks ping URL's UUID,
// key=/token:/password= values (a quoted one whole, escaped quotes and all,
// also inside JSON text; the separator stays on one line, and a bare value
// is taken whole: only a stack frame keeps its :line:col, see
// redactSecrets), keys with a known prefix
// (Anthropic/OpenAI, GitHub, Google, Tailscale, EasyPost, Slack), and any
// other long run of letters and digits mixed, except a UUID (the
// moz-extension:// host in a stack).
const SECRET = "<secret>";
const SECRET_PATTERNS = [
  [/\b(Bearer|Basic)[ \t]+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${SECRET}`],
  [/((?:hc-ping\.com|\/ping)\/)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, `$1${SECRET}`],
  [/(?<![A-Za-z0-9])(api[_-]?key|apikey|key|(?:access[_-]?|refresh[_-]?|session[_-]?)?token|secret|password|passwd|passphrase|authorization|signature|cookie)([ \t]*(?:\\?["'])?[ \t]*[:=][ \t]*)(?:\\"(?:\\\\\\"|[^"\n])*?(?<!\\)\\"|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s"'&,;)}\]#]+)/gi,
    `$1$2${SECRET}`],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AIza[\w-]{30,}|tskey-[\w-]{10,}|EZ[AT]K\w{20,}|xox[abpr]-[\w-]{10,})/g,
    SECRET],
  [/(?<![\w-])(?![0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-]))(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{32,}(?![\w-])/gi,
    SECRET],
];

function redactText(text) {
  return SECRET_PATTERNS.reduce((out, [pattern, to]) => out.replace(pattern, to), text);
}

// A stack frame, Chrome's ("    at f (url:1:2)", "    at url:1:2") or
// Firefox's ("f@url:1:2"): before the URL, the URL, its :line:col, after.
const CHROME_FRAME = /^(\s*at\s(?:.*?\()?)(\S+?)(:\d+:\d+)(\)?\s*)$/;
const FIREFOX_FRAME = /^([^@\s]*@)(\S+?)(:\d+:\d+)(\s*)$/;

// Text with the secrets out. In a line that is a stack frame only its URL
// is scrubbed, so the frame keeps its :line:col; anywhere else a value is
// replaced whole (token=example:123:456 -> token=<secret>).
function redactSecrets(text) {
  return String(text).split("\n").map((line) => {
    const frame = CHROME_FRAME.exec(line) ?? FIREFOX_FRAME.exec(line);
    return frame ? `${frame[1]}${redactText(frame[2])}${frame[3]}${frame[4]}` : redactText(line);
  }).join("\n");
}

// A "url:line:col" location (a data.source field): the URL scrubbed, the
// numbers kept.
function redactLocation(text) {
  const m = /^(.*?)((?::\d+){1,2})$/s.exec(String(text));
  return m ? `${redactSecrets(m[1])}${m[2]}` : redactSecrets(text);
}

// Whether a data field's name says it holds a credential: one of its words
// (client_secret, x-api-key, accessToken) is one of these, or "api key".
// "author" and the like are not.
const CREDENTIAL_WORDS = new Set(["apikey", "auth", "authorization", "cookie", "cookies", "credential", "credentials",
  "passphrase", "passwd", "password", "pwd", "secret", "secrets", "session", "signature", "token", "tokens"]);
function credentialKey(key) {
  const words = String(key).replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((w, i) => CREDENTIAL_WORDS.has(w) || (w === "api" && words[i + 1] === "key"));
}

// A page URL's path, without the query string or fragment (which can hold
// inmate numbers), or null if it isn't a URL.
function pagePath(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

// Text with any unpaired surrogate replaced by U+FFFD: JSON.stringify writes
// one as a \udXXX escape, which the server's strict parser refuses (422),
// losing the whole report.
function wellFormed(text) {
  return String(text).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

// Text cut to at most max UTF-16 units (the ellipsis included), never
// inside a surrogate pair (an emoji).
function clip(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  let end = max - 1;
  const code = s.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return `${s.slice(0, end)}…`;
}

// Text for a report: secrets out, cut to max, well-formed. A location
// (data.source) keeps its :line:col.
const safeText = (text, max, location = false) =>
  wellFormed(clip(location ? redactLocation(text) : redactSecrets(text), max));

// data for a report: a value under a field named for a credential
// (credentialKey) replaced whole, whatever its shape; every other string in
// it, however deep in lists and objects, as safeText (REPORT_MAX_DETAIL);
// nesting past a few levels and long lists are cut.
function safeData(value, depth = 0) {
  if (typeof value === "string") return safeText(value, REPORT_MAX_DETAIL);
  if (value === null || typeof value !== "object") return value;
  if (depth >= 4) return null;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => safeData(v, depth + 1));
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([k, v]) =>
    [wellFormed(clip(k, 64)), credentialKey(k) ? SECRET
      : k === "source" && typeof v === "string" ? safeText(v, REPORT_MAX_DETAIL, true) : safeData(v, depth + 1)]));
}

// The stack of an error (or whatever was thrown), for `exc`: the error's
// own line, then its frames. Null if there is nothing to add.
function errorStack(err) {
  if (err == null) return null;
  if (typeof err !== "object") return String(err);
  const head = `${err.name || "Error"}: ${err.message ?? ""}`;
  const stack = typeof err.stack === "string" ? err.stack.trim() : "";
  if (!stack) return head;
  // Firefox's stacks are only the frames; Chrome's start with the message.
  return stack.startsWith(head) ? stack : `${head}\n${stack}`;
}

// One event for POST /api/client-errors: the shared fields without ts and
// host (the server adds those). fields: {level, logger, msg, exc, data};
// pageUrl, if any, becomes data.url as a path only. Secrets are taken out
// of every string (msg, exc, and any in data, however deep), long text is
// cut (data's strings to REPORT_MAX_DETAIL) and never mid-character; if the
// body still doesn't fit under the server's limit, the stack and then the
// data are left out.
function buildReport({ level = "ERROR", logger = null, msg, exc = null, data = null }, { version, pageUrl } = {}) {
  const ev = {
    level, app: REPORT_APP, version: version ?? null, logger: logger === null ? null : safeText(logger, 200),
    msg: safeText(msg ?? "", REPORT_MAX_MSG),
  };
  if (exc) ev.exc = safeText(exc, REPORT_MAX_EXC);
  const url = pageUrl ? pagePath(pageUrl) : null;
  const extra = data && typeof data === "object" && !Array.isArray(data) ? safeData(data) : {};
  if (url || Object.keys(extra).length) ev.data = { ...extra, ...(url ? { url } : {}) };
  const size = (o) => new TextEncoder().encode(JSON.stringify(o)).length;
  if (size(ev) > REPORT_MAX_BYTES) delete ev.exc;
  if (size(ev) > REPORT_MAX_BYTES) ev.data = url ? { url } : undefined;
  return ev;
}

// Lets each message through once per `intervalMs`, and at most `max`
// reports in all per `intervalMs`, so an error in a loop can't flood the
// server. allow(key, now) is true if a report with that key may go now.
function reportLimiter({ intervalMs = 60000, max = 30 } = {}) {
  const lastSent = new Map(); // key -> time
  let windowStart = -Infinity;
  let windowCount = 0;
  return {
    allow(key, now = Date.now()) {
      for (const [k, t] of lastSent) if (now - t >= intervalMs) lastSent.delete(k);
      if (lastSent.has(key)) return false;
      if (now - windowStart >= intervalMs) {
        windowStart = now;
        windowCount = 0;
      }
      if (windowCount >= max) return false;
      windowCount++;
      lastSent.set(key, now);
      return true;
    },
  };
}

// Wraps a listener so an exception it throws, or a promise it returns that
// rejects, is reported with report(err) and still reaches the console as
// before. Firefox doesn't pass a content script's uncaught errors to the
// page's error events, so each listener is wrapped instead.
function reportingGuard(report) {
  const safeReport = (err) => {
    try {
      report(err);
    } catch {
      // reporting must never add an error of its own
    }
  };
  const guard = (fn) => function (...args) {
    let result;
    try {
      result = fn.apply(this, args);
    } catch (err) {
      safeReport(err);
      throw err;
    }
    if (result && typeof result.then === "function") {
      result.then(undefined, (err) => {
        safeReport(err);
        console.error(err);
      });
    }
    return result;
  };
  // For an async call that isn't awaited (fire and forget).
  guard.detach = (promise) => {
    promise?.then?.(undefined, (err) => {
      safeReport(err);
      console.error(err);
    });
  };
  return guard;
}

if (typeof module !== "undefined") {
  module.exports = { buildReport, reportLimiter, reportingGuard, pagePath, errorStack, redactSecrets, redactLocation, credentialKey, REPORT_APP, REPORT_MAX_BYTES, REPORT_MAX_DETAIL, REPORT_MAX_MSG };
}
