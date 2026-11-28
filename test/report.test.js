const test = require("node:test");
const assert = require("node:assert/strict");
const { buildReport, reportLimiter, reportingGuard, pagePath, errorStack, redactSecrets, credentialKey, REPORT_MAX_BYTES, REPORT_MAX_DETAIL, REPORT_MAX_MSG } = require("../report.js");

const size = (o) => Buffer.byteLength(JSON.stringify(o));

test("pagePath keeps the path and drops the query and fragment", () => {
  assert.equal(pagePath("https://bookportal.tdcj.texas.gov/BookPortal/protected/startShipmentEntry.action?shipment.id=12#x"),
    "/BookPortal/protected/startShipmentEntry.action");
  assert.equal(pagePath("not a url"), null);
  assert.equal(pagePath(undefined), null);
});

test("buildReport has the shared fields without ts and host", () => {
  const ev = buildReport(
    { level: "ERROR", logger: "background.upc", msg: "UPC lookup failed: IBP server HTTP 500", data: { status: 500 } },
    { version: "0.7.1", pageUrl: "http://localhost:18137/BookPortal/protected/startShipmentEntry.action?novendor=1" },
  );
  assert.deepEqual(ev, {
    level: "ERROR", app: "book-portal-extension", version: "0.7.1", logger: "background.upc",
    msg: "UPC lookup failed: IBP server HTTP 500",
    data: { status: 500, url: "/BookPortal/protected/startShipmentEntry.action" },
  });
  assert.ok(!("ts" in ev) && !("host" in ev) && !("exc" in ev));
});

test("buildReport leaves data out when there is none", () => {
  const ev = buildReport({ level: "WARNING", logger: "background", msg: "x" }, { version: "1" });
  assert.equal(ev.data, undefined);
  assert.equal(ev.level, "WARNING");
});

test("buildReport keeps the body under the server's 16 KiB limit", () => {
  const big = "é".repeat(20000);
  // (Each string in data is cut short anyway; many of them still don't fit.)
  const ev = buildReport({ msg: big, exc: big, data: { blob: Array(50).fill(big) } }, { version: "1", pageUrl: "http://x/p?q=1" });
  assert.ok(size(ev) <= REPORT_MAX_BYTES, `${size(ev)} bytes`);
  assert.ok(ev.msg.length <= 500);
  assert.deepEqual(ev.data, { url: "/p" }); // the oversized data is dropped, the path kept
  const ok = buildReport({ msg: "m", exc: "x".repeat(100000) }, { version: "1" });
  assert.ok(ok.exc.length <= 8000 && size(ok) <= REPORT_MAX_BYTES);
});

test("errorStack gives the error's line and its frames", () => {
  const err = new TypeError("bad thing");
  const s = errorStack(err);
  assert.match(s, /^TypeError: bad thing\n/);
  assert.equal(s.split("\n").filter((l) => /^TypeError/.test(l)).length, 1);
  // Firefox's stacks are frames only.
  assert.equal(errorStack({ name: "Error", message: "m", stack: "f@moz-extension://x/a.js:1:2\n" }),
    "Error: m\nf@moz-extension://x/a.js:1:2");
  assert.equal(errorStack("thrown string"), "thrown string");
  assert.equal(errorStack(null), null);
});

test("reportLimiter lets each message through once a minute", () => {
  const lim = reportLimiter({ intervalMs: 60000, max: 30 });
  assert.equal(lim.allow("a", 0), true);
  assert.equal(lim.allow("a", 1000), false);
  assert.equal(lim.allow("b", 1000), true);
  assert.equal(lim.allow("a", 59999), false);
  assert.equal(lim.allow("a", 60000), true);
});

test("reportLimiter caps all reports per minute", () => {
  const lim = reportLimiter({ intervalMs: 60000, max: 3 });
  assert.deepEqual([1, 2, 3, 4].map((i) => lim.allow(`m${i}`, i)), [true, true, true, false]);
  assert.equal(lim.allow("m5", 60001), true);
});

test("reportingGuard reports a throw and rethrows it", () => {
  const seen = [];
  const guard = reportingGuard((e) => seen.push(e.message));
  const f = guard(() => { throw new Error("boom"); });
  assert.throws(f, /boom/);
  assert.deepEqual(seen, ["boom"]);
  assert.equal(guard((a, b) => a + b)(2, 3), 5);
  assert.deepEqual(seen, ["boom"]);
});

test("reportingGuard reports a rejected promise, and detach() an unawaited one", async () => {
  const seen = [];
  const guard = reportingGuard((e) => seen.push(e.message));
  const quiet = console.error;
  console.error = () => {};
  try {
    guard(async () => { throw new Error("async boom"); })();
    guard.detach(Promise.reject(new Error("detached")));
    guard.detach(Promise.resolve(1));
    guard.detach(undefined);
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    console.error = quiet;
  }
  assert.deepEqual(seen.sort(), ["async boom", "detached"]);
});

test("reportingGuard survives a report function that throws", () => {
  const guard = reportingGuard(() => { throw new Error("report failed"); });
  assert.throws(guard(() => { throw new Error("original"); }), /original/);
});

test("buildReport takes secrets out and cuts data's text short", () => {
  const ev = buildReport({
    msg: "lookup failed: api_key=abc123def456",
    exc: "Error: Bearer eyJhbGciOiJIUzI1NiJ9.payload\nf@moz-extension://0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/background.js:1:2",
    data: { detail: `refused ${"x".repeat(1000)}`, status: 409, missing: ["tdcj"], note: "token: s3cr3t" },
  }, { version: "1" });
  assert.equal(ev.msg, "lookup failed: api_key=<secret>");
  assert.equal(ev.exc,
    "Error: Bearer <secret>\nf@moz-extension://0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b/background.js:1:2");
  assert.ok(ev.data.detail.startsWith("refused ") && ev.data.detail.length <= REPORT_MAX_DETAIL);
  assert.equal(ev.data.status, 409);
  assert.deepEqual(ev.data.missing, ["tdcj"]);
  assert.equal(ev.data.note, "token: <secret>");
});

test("redactSecrets keeps codes, numbers and words", () => {
  assert.equal(redactSecrets("TEX-00012345-1 for 01234567, ISBN 9780140449136: The portal shipment is for a different inmate"),
    "TEX-00012345-1 for 01234567, ISBN 9780140449136: The portal shipment is for a different inmate");
  assert.equal(redactSecrets("sk-ant-api03-AbCdEfGhIjKlMnOpQrSt and EZAK0123456789abcdef0123456789"), "<secret> and <secret>");
  assert.equal(redactSecrets("x 3f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a y"), "x <secret> y");
});

test("buildReport takes a quoted password whole and secrets from lists in data", () => {
  const ev = buildReport({
    msg: 'refused: password: "correct horse battery staple" for TEX-00012345-1',
    data: { list: ["ok", "token=abc123def456", { deeper: ['secret: "two words"'] }], name: "JANE DOE, 123 Main St" },
  }, { version: "1" });
  assert.equal(ev.msg, "refused: password: <secret> for TEX-00012345-1");
  assert.deepEqual(ev.data, { list: ["ok", "token=<secret>", { deeper: ["secret: <secret>"] }], name: "JANE DOE, 123 Main St" });
});

test("buildReport never cuts a character in two, so the body stays valid JSON for the server", () => {
  // An emoji (a surrogate pair) straddling each limit.
  const ev = buildReport({
    msg: `${"m".repeat(REPORT_MAX_MSG - 2)}📦 tail`,
    exc: `${"e".repeat(7998)}📦 tail`,
    data: { detail: `${"d".repeat(REPORT_MAX_DETAIL - 2)}📦 more`, list: [`${"l".repeat(REPORT_MAX_DETAIL - 2)}📦x`], odd: "lone \uD83D here" },
  }, { version: "1" });
  const body = JSON.stringify(ev);
  assert.doesNotMatch(body, /\\ud[89ab][0-9a-f]{2}/i);
  assert.equal(JSON.stringify(JSON.parse(body)), body);
  assert.equal(ev.msg, `${"m".repeat(REPORT_MAX_MSG - 2)}…`);
  assert.equal(ev.exc, `${"e".repeat(7998)}…`);
  assert.equal(ev.data.detail, `${"d".repeat(REPORT_MAX_DETAIL - 2)}…`);
  assert.equal(ev.data.list[0], `${"l".repeat(REPORT_MAX_DETAIL - 2)}…`);
  assert.equal(ev.data.odd, "lone \uFFFD here");
});

test("buildReport replaces whole any value under a field named for a credential", () => {
  const ev = buildReport({
    msg: "m",
    data: {
      password: "hunter2",
      nested: { client_secret: "s", "x-api-key": 1234, accessToken: ["a", "b"] },
      list: [{ auth: { user: "u" } }],
      sessionId: "abc",
      author: "Fyodor Dostoyevsky",
      operation: "api.requests.portal-registrations.post",
    },
  }, { version: "1" });
  assert.deepEqual(ev.data, {
    password: "<secret>",
    nested: { client_secret: "<secret>", "x-api-key": "<secret>", accessToken: "<secret>" },
    list: [{ auth: "<secret>" }],
    sessionId: "<secret>",
    author: "Fyodor Dostoyevsky",
    operation: "api.requests.portal-registrations.post",
  });
  assert.ok(credentialKey("api_key") && credentialKey("apiKey") && !credentialKey("authorName") && !credentialKey("status"));
});

test("redactSecrets takes a quoted value with escaped quotes whole, also inside JSON text", () => {
  assert.equal(redactSecrets('password: "a\\"b c" tail'), "password: <secret> tail");
  assert.equal(redactSecrets(JSON.stringify({ detail: { password: 'a"b c' } })), '{"detail":{"password":<secret>}}');
  assert.equal(redactSecrets(JSON.stringify(JSON.stringify({ password: 'a"b c d' }))), '"{\\"password\\":<secret>}"');
});

test("redactSecrets keeps the next frame after a key at the end of a line", () => {
  // A key at the end of one line can't take the next frame.
  assert.equal(redactSecrets("Error: missing cookie:\n    at renderRows (moz-extension://x/content.js:1:2)"),
    "Error: missing cookie:\n    at renderRows (moz-extension://x/content.js:1:2)");
  // A frame whose URL carries a credential loses its :line:col.
  assert.equal(redactSecrets("    at f (https://x/app.js?api_key=abc123:10:20)\nf@https://x/a.js?token=zz9:3:4"),
    "    at f (https://x/app.js?api_key=<secret>)\nf@https://x/a.js?token=<secret>");
  assert.equal(redactSecrets("GET https://hc-ping.com/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b"), "GET https://hc-ping.com/<secret>");
});

test("redactSecrets replaces a credential value whole, any :digits tail included", () => {
  assert.equal(redactSecrets("lookup failed: token=example:123:456 later"), "lookup failed: token=<secret> later");
  assert.equal(redactSecrets("password=abc:1"), "password=<secret>");
  // A line that looks like a stack frame is no exception.
  assert.equal(redactSecrets("    at token=example:123:456"), "    at token=<secret>");
  const ev = buildReport({ msg: "token=example:123:456", data: { source: "https://x/a.js?token=abc:9:8", note: "token=example:123:456" } },
    { version: "1" });
  assert.equal(ev.msg, "token=<secret>");
  assert.deepEqual(ev.data, { source: "https://x/a.js?token=<secret>", note: "token=<secret>" });
});

test("redactSecrets scrubs a long hostile line quickly", () => {
  for (const unit of ["at (", "a(", 'password=\\"', "x"]) {
    const line = unit.repeat(Math.ceil((16 * 1024) / unit.length));
    const start = performance.now();
    redactSecrets(line);
    assert.ok(performance.now() - start < 50, `${unit}: ${performance.now() - start} ms`);
  }
});
