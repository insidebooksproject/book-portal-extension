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
// report: an Authorization value, key=/token:/password= values, keys with a
// known prefix (Anthropic/OpenAI, GitHub, Google, Tailscale, EasyPost,
// Slack), and any other long run of letters and digits mixed, except a UUID
// (the moz-extension:// host in a stack).
const SECRET = "<secret>";
const SECRET_PATTERNS = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${SECRET}`],
  [/\b(api[_-]?key|apikey|key|(?:access[_-]?|refresh[_-]?)?token|secret|password|passwd|authorization|signature)(\s*["']?\s*[:=]\s*["']?)[^\s"'&,;)}\]]+/gi,
    `$1$2${SECRET}`],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AIza[\w-]{30,}|tskey-[\w-]{10,}|EZ[AT]K\w{20,}|xox[abpr]-[\w-]{10,})/g,
    SECRET],
  [/(?<![\w-])(?![0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\w-]))(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{32,}(?![\w-])/gi,
    SECRET],
];

function redactSecrets(text) {
  return SECRET_PATTERNS.reduce((out, [pattern, to]) => out.replace(pattern, to), String(text));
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

function clip(text, max) {
  const s = String(text);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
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
// of the text (msg, exc and data's text fields), and long text is cut, data's
// text fields to REPORT_MAX_DETAIL; if the body still doesn't fit under the
// server's limit, the stack and then the data are left out.
function buildReport({ level = "ERROR", logger = null, msg, exc = null, data = null }, { version, pageUrl } = {}) {
  const ev = { level, app: REPORT_APP, version: version ?? null, logger, msg: clip(redactSecrets(msg ?? ""), REPORT_MAX_MSG) };
  if (exc) ev.exc = clip(redactSecrets(exc), REPORT_MAX_EXC);
  const url = pageUrl ? pagePath(pageUrl) : null;
  const extra = data && typeof data === "object" && !Array.isArray(data)
    ? Object.fromEntries(Object.entries(data).map(([k, v]) =>
      [k, typeof v === "string" ? clip(redactSecrets(v), REPORT_MAX_DETAIL) : v]))
    : {};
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
  module.exports = { buildReport, reportLimiter, reportingGuard, pagePath, errorStack, redactSecrets, REPORT_APP, REPORT_MAX_BYTES, REPORT_MAX_DETAIL };
}
