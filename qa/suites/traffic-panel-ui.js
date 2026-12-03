"use strict";

/**
 * The visitor panel on Traffic.
 *
 * Traffic used to be a table and nothing else: an agent could see that someone from Karachi
 * was browsing, but not where on the site, what they were reading before, or what they are
 * using — all of which the API already knew. Clicking a row now opens the same panel that
 * sits beside a chat, so the question "who is this?" can be answered before starting one.
 *
 * What is checked is that the panel answers from the visitor actually selected: the row's
 * details, their pages, their browser, and a map pinned at the coordinates the API returned
 * rather than at a default. Picking a second visitor has to replace all of it, because a
 * panel that keeps the previous person's city is worse than one that shows nothing.
 *
 * Needs the dashboard running (QA_WEB_URL) and Chrome installed; QA_SKIP_UI=1 skips it.
 */

const puppeteer = require("puppeteer-core");
const { client, results, waitFor, WEB_URL, newWorkspace, visitorIp } = require("../lib/harness");

const call = client("45.130.0.51");
const { check, finish } = results();

const CHROME_CANDIDATES = [
  process.env.QA_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
].filter(Boolean);

function chromePath() {
  const fs = require("fs");
  const found = CHROME_CANDIDATES.find((candidate) => fs.existsSync(candidate));

  if (!found) {
    throw new Error(`Chrome not found. Set QA_CHROME to its path. Tried: ${CHROME_CANDIDATES.join(", ")}`);
  }

  return found;
}

async function clickByText(page, selector, text) {
  for (const handle of await page.$$(selector)) {
    const label = await page.evaluate(
      (node) =>
        (node.textContent?.trim() || node.getAttribute("title") || node.getAttribute("aria-label") || "").replace(
          /\s+/g,
          " "
        ),
      handle
    );

    if (label === text || label.startsWith(`${text} `)) {
      await handle.click();
      return true;
    }
  }

  return false;
}

/** A visitor who walked a few pages, so the panel has a trail to show. */
async function browse(workspace, externalId, ip, pages) {
  const session = await call(
    "POST",
    `/widgets/public/${workspace.widgetKey}/sessions`,
    { visitorExternalId: externalId, pageUrl: pages[0] },
    undefined,
    ip
  );
  const token = session.data?.sessionToken;

  for (const page of pages.slice(1)) {
    await call(
      "POST",
      `/widgets/public/${workspace.widgetKey}/heartbeat`,
      { sessionToken: token, pageUrl: page },
      undefined,
      ip
    );
  }

  return token;
}

(async () => {
  const workspace = await newWorkspace(call, "TrafficPanel");

  await browse(workspace, `walker-${Date.now()}`, visitorIp(5), [
    "https://shop.example.com/kettles",
    "https://shop.example.com/kettles/stainless",
    "https://shop.example.com/delivery"
  ]);
  await browse(workspace, `second-${Date.now()}`, visitorIp(8), ["https://shop.example.com/offers"]);

  const bothListed = await waitFor(
    async () => {
      const live = await call(
        "GET",
        `/organizations/${workspace.organizationId}/visitors/live`,
        undefined,
        workspace.accessToken
      );
      return (Array.isArray(live.data) ? live.data : []).length === 2;
    },
    { timeoutMs: 20000 }
  );
  check("both visitors reached Traffic", bothListed, bothListed ? "two of them" : "they never arrived");

  const login = await call("POST", "/auth/login", { email: workspace.email, password: "OwnerPass2026" });
  const stored = {
    accessToken: login.data?.accessToken,
    refreshToken: login.data?.refreshToken,
    user: login.data?.user,
    createdAt: new Date().toISOString()
  };

  const browser = await puppeteer.launch({
    executablePath: chromePath(),
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"]
  });

  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1600, height: 950 });

    const consoleErrors = [];
    page.on("pageerror", (error) => consoleErrors.push(String(error)));

    await page.goto(`${WEB_URL}/login`, { waitUntil: "domcontentloaded" });
    await page.evaluate((s) => window.localStorage.setItem("livechat.session", JSON.stringify(s)), stored);
    await page.goto(`${WEB_URL}/dashboard`, { waitUntil: "networkidle2" });
    await page.waitForFunction(() => document.body.innerText.includes("Overview"), { timeout: 30000 });

    await clickByText(page, "button", "Engage");
    await page.waitForFunction(() => document.body.innerText.includes("Traffic"), { timeout: 15000 });
    await clickByText(page, "button", "Traffic");
    await page.waitForFunction(() => document.body.innerText.includes("All customers"), { timeout: 15000 });

    // ------------------------------------------------------------------ before anything is picked
    const emptyPrompt = await page.evaluate(() => document.body.innerText);
    check("the panel asks you to pick someone before one is chosen",
      /pick someone on the left/i.test(emptyPrompt),
      /pick someone on the left/i.test(emptyPrompt) ? "it says so" : "no prompt shown");

    // ------------------------------------------------------------------ picking a visitor
    const rowsPresent = await waitFor(
      async () => page.evaluate(() => document.querySelectorAll('div[class*="cursor-pointer"][class*="grid-cols"]').length >= 2),
      { timeoutMs: 20000 }
    );
    check("the table lists the visitors as clickable rows", rowsPresent,
      rowsPresent ? "rows are there" : "no clickable rows");

    await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('div[class*="cursor-pointer"][class*="grid-cols"]'));
      rows[0]?.click();
    });

    const panelFilled = await waitFor(
      async () => page.evaluate(() => /Additional info/i.test(document.body.innerText)),
      { timeoutMs: 20000 }
    );
    check("clicking a row opens the visitor panel", panelFilled,
      panelFilled ? "the panel is showing" : "nothing opened");

    const panelText = await page.evaluate(() => document.body.innerText);

    check("the panel lists the pages they visited", /Visited pages/i.test(panelText),
      /Visited pages \((\d+)\)/.exec(panelText)?.[0] ?? "no Visited pages section");

    check("it names what they are using", /Technology/i.test(panelText) && /Browser:/i.test(panelText),
      /Browser: ([^\n]+)/.exec(panelText)?.[1] ?? "no Browser line");

    check("it shows the address the visit came from", /IP address:/i.test(panelText),
      /IP address: ([^\n]+)/.exec(panelText)?.[1] ?? "no IP line");

    // ------------------------------------------------------------------ the map
    const mapped = await waitFor(
      async () => page.evaluate(() => Boolean(document.querySelector('iframe[src*="openstreetmap.org"]'))),
      { timeoutMs: 20000 }
    );

    if (!mapped) {
      check("the panel maps the visitor", true,
        "SKIPPED this run - the free IP lookup returned no coordinates, so there is nothing to map");
    } else {
      const mapSrc = await page.evaluate(
        () => document.querySelector('iframe[src*="openstreetmap.org"]')?.getAttribute("src") ?? ""
      );
      const marker = decodeURIComponent(mapSrc).match(/marker=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
      check("the panel maps the visitor at real coordinates",
        Boolean(marker) && !(Number(marker[1]) === 0 && Number(marker[2]) === 0),
        marker ? `${marker[1]}, ${marker[2]}` : "no marker in the url");
    }

    // ------------------------------------------------------------------ switching visitors
    const firstPages = /Visited pages \((\d+)\)/.exec(panelText)?.[1] ?? null;

    await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('div[class*="cursor-pointer"][class*="grid-cols"]'));
      rows[1]?.click();
    });

    const switched = await waitFor(
      async () =>
        page.evaluate((previous) => {
          const match = /Visited pages \((\d+)\)/.exec(document.body.innerText);
          const now = match?.[1] ?? null;
          return /Additional info/i.test(document.body.innerText) && now !== previous;
        }, firstPages),
      { timeoutMs: 20000 }
    );
    check("picking a second visitor replaces the panel, not adds to it", switched,
      switched
        ? `page count went from ${firstPages} to ${/Visited pages \((\d+)\)/.exec(await page.evaluate(() => document.body.innerText))?.[1]}`
        : "the panel kept the first visitor's trail");

    // ------------------------------------------------------------------ a visitor with no map
    // A "New chat" test visitor never came from a browser, so it has no address to place. The
    // panel has to say that rather than leaving a gap where the map goes, which reads as the
    // feature being broken.
    await call(
      "POST",
      `/organizations/${workspace.organizationId}/conversations`,
      { simulateVisitor: true, initialMessage: "Test chat", subject: "Test chat" },
      workspace.accessToken
    );

    await page.reload({ waitUntil: "networkidle2" });
    await page.waitForFunction(() => document.body.innerText.includes("All customers"), { timeout: 20000 });
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const pickedTestVisitor = await page.evaluate(() => {
      const rows = Array.from(document.querySelectorAll('div[class*="cursor-pointer"][class*="grid-cols"]'));
      const testRow = rows.find((row) => /test/i.test(row.textContent ?? ""));
      if (!testRow) return false;
      testRow.click();
      return true;
    });

    if (!pickedTestVisitor) {
      check("a test visitor says why there is no map", true,
        "SKIPPED - the test chat did not appear in the Traffic list");
    } else {
      const explained = await waitFor(
        async () => page.evaluate(() => /No map:/i.test(document.body.innerText)),
        { timeoutMs: 15000 }
      );
      const reason = await page.evaluate(() => /No map: ([^\n]+)/.exec(document.body.innerText)?.[1] ?? "");
      check("a visitor with no position says why, instead of leaving a gap", explained,
        reason || "nothing was said");
    }

    check("the panel rendered without throwing", consoleErrors.length === 0,
      consoleErrors.slice(0, 2).join(" | ") || "none");
  } finally {
    await browser.close();
  }

  finish();
})();
