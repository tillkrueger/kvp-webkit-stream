/**
 * kvp-webkit-stream: runs a real WebKit (the Safari engine) and streams what it draws as JPEG frames over a
 * WebSocket, so the GNTV phone-preview shell can show "Safari" next to "Chrome" for the same URL and device size.
 *
 * Honest limits: this is Playwright's WebKit build on Linux, the same rendering engine family as iOS Safari
 * (layout, CSS, JS), but it is not iOS itself (no iOS compositor, URL/bottom bars or exact 3D behaviour).
 *
 * Safety: only pages on ALLOWED_HOST_SUFFIXES can be opened (also on every navigation), a shared TOKEN is
 * required, and at most MAX_SESSIONS run at once.
 *
 * Protocol (WebSocket  /stream?token=T&url=U&w=393&h=852&dpr=3&fps=6):
 *   server -> client: binary JPEG frames; text JSON {t:"url",url} when the page navigates, {t:"err",msg}
 *   client -> server: JSON {t:"tap",x,y} {t:"scroll",x,y,dy} {t:"key",k} {t:"nav",url} {t:"back"}
 */
const http = require("http");
const { WebSocketServer } = require("ws");
const { webkit } = require("playwright");

const PORT = process.env.PORT || 10000;
const TOKEN = process.env.TOKEN || "";
const SUFFIXES = (process.env.ALLOWED_HOST_SUFFIXES || ".vercel.app,.globalnation.tv,.globalnation-x.com")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const MAX_SESSIONS = Number(process.env.MAX_SESSIONS || 2);
const IOS_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const allowed = (u) => {
  try {
    const x = new URL(u);
    if (x.protocol !== "https:") return false;
    const h = x.hostname.toLowerCase();
    return SUFFIXES.some((s) => h.endsWith(s));
  } catch {
    return false;
  }
};

let browser = null;
let sessions = 0;
async function getBrowser() {
  if (!browser || !browser.isConnected()) browser = await webkit.launch();
  return browser;
}

const server = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname !== "/stream" || (TOKEN && u.searchParams.get("token") !== TOKEN)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => run(ws, u.searchParams));
});

async function run(ws, q) {
  const url = q.get("url") || "";
  const w = Math.min(1000, Math.max(200, Number(q.get("w")) || 393));
  const h = Math.min(2000, Math.max(300, Number(q.get("h")) || 852));
  const dpr = Math.min(3, Math.max(1, Number(q.get("dpr")) || 2));
  const fps = Math.min(12, Math.max(1, Number(q.get("fps")) || 6));
  if (!allowed(url)) {
    ws.send(JSON.stringify({ t: "err", msg: "url not allowed" }));
    ws.close();
    return;
  }
  if (sessions >= MAX_SESSIONS) {
    ws.send(JSON.stringify({ t: "err", msg: "busy" }));
    ws.close();
    return;
  }
  sessions += 1;
  let ctx;
  let alive = true;
  ws.on("close", () => {
    alive = false;
  });
  try {
    const b = await getBrowser();
    ctx = await b.newContext({
      viewport: { width: w, height: h },
      deviceScaleFactor: dpr,
      isMobile: true,
      hasTouch: true,
      userAgent: IOS_UA,
    });
    const page = await ctx.newPage();
    await page.route("**/*", (route) => {
      const r = route.request();
      if (r.isNavigationRequest() && r.frame() === page.mainFrame() && !allowed(r.url())) return route.abort();
      return route.continue();
    });
    page.on("framenavigated", (f) => {
      if (f === page.mainFrame() && ws.readyState === 1) ws.send(JSON.stringify({ t: "url", url: f.url() }));
    });
    // the app lets the preview shell know it should not wrap itself in a frame
    await ctx.addCookies([{ name: "tx_nodevice", value: "1", url }]);
    page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});

    ws.on("message", async (data) => {
      try {
        const m = JSON.parse(String(data));
        if (m.t === "tap") await page.touchscreen.tap(m.x, m.y);
        else if (m.t === "scroll") {
          await page.mouse.move(m.x || w / 2, m.y || h / 2);
          await page.mouse.wheel(0, m.dy || 0);
        } else if (m.t === "key") await page.keyboard.press(String(m.k));
        else if (m.t === "nav" && allowed(m.url)) await page.goto(m.url, { waitUntil: "domcontentloaded" });
        else if (m.t === "back") await page.goBack();
      } catch {}
    });

    const frame = async () => {
      while (alive) {
        const t0 = Date.now();
        try {
          const buf = await page.screenshot({ type: "jpeg", quality: 72 });
          if (ws.readyState === 1 && ws.bufferedAmount < 2_000_000) ws.send(buf);
        } catch {}
        const wait = Math.max(0, 1000 / fps - (Date.now() - t0));
        await new Promise((r) => setTimeout(r, wait));
      }
    };
    await frame();
  } catch (e) {
    if (ws.readyState === 1) ws.send(JSON.stringify({ t: "err", msg: String(e && e.message).slice(0, 200) }));
  } finally {
    sessions -= 1;
    try {
      if (ctx) await ctx.close();
    } catch {}
    try {
      ws.close();
    } catch {}
  }
}

server.listen(PORT, () => console.log("kvp-webkit-stream on", PORT));
