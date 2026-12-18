
const express = require("express");
const dns = require("node:dns").promises;
const ipaddr = require("ipaddr.js");
const cheerio = require("cheerio");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.static("public"));

async function validateUrl(value) {
  const url = new URL(value);

  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only HTTP and HTTPS are allowed");
  }

  if (url.username || url.password) {
    throw new Error("URL credentials are not allowed");
  }

  const records = await dns.lookup(url.hostname, {
    all: true,
    verbatim: true
  });

  if (!records.length) throw new Error("Host not found");

  for (const record of records) {
    const address = ipaddr.parse(record.address);

    if (address.range() !== "unicast") {
      throw new Error("Private network access blocked");
    }
  }

  return url;
}

app.get("/proxy", async (req, res) => {
  try {
    let target = req.query.url;

    if (typeof target !== "string" || !target) {
      return res.status(400).send("Website URL required");
    }

    let response;

    for (let i = 0; i < 6; i++) {
      const url = await validateUrl(target);

      response = await fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
        headers: {
          "User-Agent": "Mozilla/5.0 UAEProxy"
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

    if (!response || [301, 302, 303, 307, 308].includes(response.status)) {
      return res.status(502).send("Too many redirects");
    }

    if (!response.ok) {
      return res.status(response.status).send("Website request failed");
    }

    const contentType = response.headers.get("content-type") || "";

    if (!contentType.includes("text/html")) {
      res.set("Content-Type", contentType);
      return res.send(Buffer.from(await response.arrayBuffer()));
    }

    let html = await response.text();
    const base = new URL(target);
    const $ = cheerio.load(html);

    function rewriteUrl(value) {
      if (!value || value.startsWith("#") ||
          /^(data:|javascript:|mailto:|tel:)/i.test(value)) {
        return value;
      }

      try {
        const absolute = new URL(value, base).href;

        return "/proxy?url=" + encodeURIComponent(absolute);
      } catch {
        return value;
      }
    }

    $("a[href], link[href], img[src], script[src], iframe[src], source[src], form[action]")
      .each((_, element) => {
        ["href", "src", "action"].forEach(attr => {
          const value = $(element).attr(attr);

          if (value) {
            $(element).attr(attr, rewriteUrl(value));
          }
        });
      });

    $("base").remove();

    res.set({
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff"
    });

    res.send($.html());

  } catch (error) {
    console.error("Proxy error:", error.message);
    res.status(400).send("Proxy error: " + error.message);
  }
});

app.get("/health", (req, res) => {
  res.json({ status: "online" });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log("UAE Proxy running on port " + PORT);
});
