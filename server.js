
const express = require("express");
const dns = require("node:dns").promises;
const ipaddr = require("ipaddr.js");
const cheerio = require("cheerio");

const app = express();
const PORT = process.env.PORT || 3000;

const MAIN_ORIGIN =
  process.env.MAIN_ORIGIN ||
  "https://telegram-channel-app.com.birrgo.online";

app.disable("x-powered-by");
app.use(express.static("public"));

app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", MAIN_ORIGIN);
  res.setHeader("Vary", "Origin");
  next();
});

function safeIP(address) {
  try {
    const parsed = ipaddr.parse(address);
    return parsed.range() === "unicast";
  } catch {
    return false;
  }
}

async function validateURL(value) {
  const url = new URL(value);

  if (!["http:", "https:"].includes(url.protocol)) {
    throw Error("Only HTTP and HTTPS are allowed");
  }

  if (url.username || url.password) {
    throw Error("URL credentials are not allowed");
  }

  if (url.port && !["80", "443"].includes(url.port)) {
    throw Error("Port not allowed");
  }

  const records = await dns.lookup(url.hostname, {
    all: true,
    verbatim: true
  });

  if (!records.length) throw Error("Host not found");

  for (const record of records) {
    if (!safeIP(record.address)) {
      throw Error("Private or reserved IP blocked");
    }
  }

  return url;
}

function proxyURL(value, base) {
  if (!value) return value;

  const v = value.trim();

  if (
    v.startsWith("#") ||
    /^(data:|javascript:|mailto:|tel:|blob:)/i.test(v)
  ) return value;

  try {
    const absolute = new URL(v, base);

    if (!["http:", "https:"].includes(absolute.protocol)) {
      return value;
    }

    return "/proxy?url=" + encodeURIComponent(absolute.href);
  } catch {
    return value;
  }
}

function rewriteCSS(css, base) {
  return css.replace(
    /url\(\s*(['"]?)(.*?)\1\s*\)/gi,
    (match, quote, value) => {
      if (!value || /^(data:|blob:|#)/i.test(value)) {
        return match;
      }

      const rewritten = proxyURL(value, base);
      return `url("${rewritten}")`;
    }
  ).replace(
    /@import\s+(?:url\()?['"]([^'"]+)['"]\)?/gi,
    (match, value) => {
      return match.replace(value, proxyURL(value, base));
    }
  );
}

app.get("/health", (req, res) => {
  res.json({
    status: "online",
    service: "Frankfurt Proxy"
  });
});

app.get("/proxy", async (req, res) => {
  try {
    let target = req.query.url;

    if (typeof target !== "string" || !target) {
      return res.status(400).send("Website URL required");
    }

    let response;
    let finalURL;

    for (let i = 0; i < 8; i++) {
      const url = await validateURL(target);
      finalURL = url;

      response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 Chrome/120.0 Mobile Safari/537.36",
          "Accept":
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          ...(req.headers["accept-language"]
            ? { "Accept-Language": req.headers["accept-language"] }
            : {}),
          ...(req.headers.cookie
            ? { Cookie: req.headers.cookie }
            : {})
        }
      });

      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");

        if (!location) break;

        target = new URL(location, url).href;
        continue;
      }

      break;
    }

    if (
      !response ||
      [301, 302, 303, 307, 308].includes(response.status)
    ) {
      return res.status(502).send("Redirect limit reached");
    }

    const contentType =
      response.headers.get("content-type") || "application/octet-stream";

    if (!response.ok) {
      return res.status(response.status).send("Website request failed");
    }

    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");

    // Forward basic upstream cookies.
    const cookies = response.headers.getSetCookie?.() || [];

    if (cookies.length) {
      const safeCookies = cookies.map(cookie =>
        cookie
          .replace(/;\s*Domain=[^;]*/ig, "")
          .replace(/;\s*SameSite=[^;]*/ig, "; SameSite=None; Secure")
      );

      res.setHeader("Set-Cookie", safeCookies);
    }

    if (contentType.includes("text/css")) {
      const css = await response.text();
      res.type("text/css");
      return res.send(rewriteCSS(css, finalURL));
    }

    if (!contentType.includes("text/html")) {
      res.setHeader("Content-Type", contentType);
      return res.send(Buffer.from(await response.arrayBuffer()));
    }

    let html = await response.text();
    const $ = cheerio.load(html);

    // Remove original base URLs.
    $("base").remove();

    // Rewrite HTML resources and links.
    $("a[href], link[href], img[src], script[src], iframe[src], source[src], video[src], audio[src], form[action]").each((_, element) => {
      const tag = element.tagName.toLowerCase();

      const attributes = ["href", "src", "action"];

      for (const attr of attributes) {
        const value = $(element).attr(attr);

        if (value) {
          $(element).attr(attr, proxyURL(value, finalURL));
        }
      }

      if (tag === "a") {
        $(element).removeAttr("target");
      }

      if (tag === "form") {
        $(element).attr("method",
          ($(element).attr("method") || "GET").toUpperCase()
        );
      }
    });

    // Rewrite inline styles.
    $("[style]").each((_, el) => {
      const style = $(el).attr("style");
      $(el).attr("style", rewriteCSS(style, finalURL));
    });

    // Rewrite style blocks.
    $("style").each((_, el) => {
      $(el).text(rewriteCSS($(el).text(), finalURL));
    });

    // Inform the browser toolbar about navigation.
    const bridge = `
      <script>
      (() => {
        const notify = () => {
          try {
            parent.postMessage({
              type: "proxy-navigation",
              url: location.href
            }, ${JSON.stringify(MAIN_ORIGIN)});
          } catch(e) {}
        };

        window.addEventListener("load", notify);
        window.addEventListener("popstate", notify);
        window.addEventListener("hashchange", notify);

        document.addEventListener("click", () => {
          setTimeout(notify, 100);
        }, true);

        setInterval(notify, 1500);
      })();
      </script>
    `;

    $("head").prepend(bridge);

    // Prevent upstream pages from framing this response.
    res.removeHeader("X-Frame-Options");

    res.setHeader(
      "Content-Type",
      "text/html; charset=utf-8"
    );

    res.send($.html());

  } catch (error) {
    console.error("Proxy error:", error);

    if (!res.headersSent) {
      res.status(502).send(
        "Proxy error: " + error.message
      );
    }
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("Frankfurt Proxy running on port " + PORT);
});
