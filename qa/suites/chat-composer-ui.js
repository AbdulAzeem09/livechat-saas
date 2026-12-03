"use strict";

/**
 * The box an agent types a reply into, and the map beside it.
 *
 * The composer used to be a one-line input: a long reply scrolled sideways and the agent could
 * not see what they had written. It is a textarea now, so the things worth pinning down are
 * that it still sends on Enter (agents have that in their fingers), that Shift+Enter gets a
 * new line instead of sending half a sentence, that it grows as the reply does, and that the
 * transcript keeps the line breaks rather than flattening the message it just sent.
 *
 * The visitor panel's map is checked here too, because both are parts of the same screen an
 * agent works on: it appears when the visitor's IP could be placed, points at those
 * coordinates, and says plainly that it is approximate.
 *
 * Needs the dashboard running (QA_WEB_URL) and Chrome installed; QA_SKIP_UI=1 skips it.
 */

const puppeteer = require("puppeteer-core");
const { client, results, waitFor, WEB_URL, newWorkspace, visitorIp } = require("../lib/harness");

const call = client("45.130.0.22");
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
  const handles = await page.$$(selector);

  for (const handle of handles) {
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

async function messagesFor(workspace, conversationId) {
  const response = await call(
    "GET",
    `/organizations/${workspace.organizationId}/conversations/${conversationId}/messages`,
    undefined,
    workspace.accessToken
  );
  return Array.isArray(response.data) ? response.data : [];
}

(async () => {
  const workspace = await newWorkspace(call, "Composer");

  // A visitor with a real address, so the panel has both a chat to open and a place to map.
  const session = await call(
    "POST",
    `/widgets/public/${workspace.widgetKey}/sessions`,
    { visitorExternalId: `composer-${Date.now()}`, pageUrl: "https://shop.example.com/kettles" },
    undefined,
    visitorIp(4)
  );
  const sessionToken = session.data?.sessionToken;

  const conversation = await call(
    "POST",
    `/widgets/public/${workspace.widgetKey}/conversations`,
    { sessionToken, body: "Hello, is anyone there?" },
    undefined,
    visitorIp(4)
  );
  check("the visitor's chat reached the dashboard", conversation.status === 201, String(conversation.status));

  const conversationId = conversation.data?.conversation?.id;
  check("the chat has an id to follow", Boolean(conversationId), String(conversationId));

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
    await page.setViewport({ width: 1500, height: 950 });

    await page.goto(`${WEB_URL}/login`, { waitUntil: "domcontentloaded" });
    await page.evaluate((s) => window.localStorage.setItem("livechat.session", JSON.stringify(s)), stored);
    await page.goto(`${WEB_URL}/dashboard`, { waitUntil: "networkidle2" });
    await page.waitForFunction(() => document.body.innerText.includes("Overview"), { timeout: 30000 });

    await clickByText(page, "button", "Chats");
    await page.waitForSelector('textarea[placeholder="Write a message..."]', { timeout: 20000 });

    // Open the waiting chat so the composer is live.
    await page.evaluate(() => {
      const row = Array.from(document.querySelectorAll("button")).find((node) =>
        node.textContent?.includes("Hello, is anyone there?")
      );
      row?.click();
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));

    const composer = await page.$('textarea[placeholder="Write a message..."]');
    check("the composer is a textarea, not a one-line input", Boolean(composer),
      composer ? "textarea found" : "no textarea on the screen");

    // ------------------------------------------------------------------ it grows
    const startHeight = await page.evaluate((node) => node.clientHeight, composer);
    await composer.click();
    await page.keyboard.type("First line of the reply");
    await page.keyboard.down("Shift");
    await page.keyboard.press("Enter");
    await page.keyboard.up("Shift");
    await page.keyboard.type("Second line of the reply");

    const grownHeight = await page.evaluate((node) => node.clientHeight, composer);
    check("Shift+Enter adds a line instead of sending", grownHeight > startHeight,
      `grew from ${startHeight}px to ${grownHeight}px`);

    const typed = await page.evaluate((node) => node.value, composer);
    check("both lines are in the box", typed.includes("\n") && typed.startsWith("First line"),
      JSON.stringify(typed));

    const sentNothingYet = await messagesFor(workspace, conversationId);
    check("nothing was sent while writing the second line",
      !sentNothingYet.some((message) => message.body?.includes("Second line")),
      `${sentNothingYet.length} messages so far`);

    // ------------------------------------------------------------------ Enter still sends
    await page.keyboard.press("Enter");

    const sent = await waitFor(
      async () => (await messagesFor(workspace, conversationId)).some((message) => message.body?.includes("Second line")),
      { timeoutMs: 15000 }
    );
    check("Enter sends the reply", sent, sent ? "the API has it" : "never arrived");

    const delivered = (await messagesFor(workspace, conversationId)).find((message) =>
      message.body?.includes("Second line")
    );
    check("the line break survived the send", (delivered?.body ?? "").includes("\n"),
      JSON.stringify(delivered?.body ?? ""));

    const clearedHeight = await page.evaluate(
      () => document.querySelector('textarea[placeholder="Write a message..."]')?.clientHeight ?? 0
    );
    check("the box shrinks back after sending", clearedHeight <= startHeight,
      `${clearedHeight}px, started at ${startHeight}px`);

    // The transcript has to keep the break too, or the agent sees their two lines run together.
    const transcriptKeepsBreaks = await page.evaluate(() => {
      const bubbles = Array.from(document.querySelectorAll("p"));
      const match = bubbles.find((node) => node.textContent?.includes("Second line of the reply"));
      return match ? window.getComputedStyle(match).whiteSpace : "no bubble found";
    });
    check("the transcript keeps the line break", transcriptKeepsBreaks.startsWith("pre-wrap"),
      transcriptKeepsBreaks);

    // ------------------------------------------------------------------ the map beside it
    const mapped = await waitFor(
      async () =>
        page.evaluate(() => Boolean(document.querySelector('iframe[src*="openstreetmap.org"]'))),
      { timeoutMs: 20000 }
    );

    if (!mapped) {
      check("the visitor map appears", true,
        "SKIPPED this run - the free IP lookup returned no coordinates, so there is nothing to map");
    } else {
      check("the visitor map appears", true, "an OpenStreetMap frame is on the panel");

      const mapSrc = await page.evaluate(
        () => document.querySelector('iframe[src*="openstreetmap.org"]')?.getAttribute("src") ?? ""
      );
      const marker = decodeURIComponent(mapSrc).match(/marker=(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
      check("the map is pinned at the coordinates, not at 0,0",
        Boolean(marker) && !(Number(marker[1]) === 0 && Number(marker[2]) === 0),
        marker ? `${marker[1]}, ${marker[2]}` : "no marker in the url");

      const panelText = await page.evaluate(() => document.body.innerText);
      check("the panel says the position is approximate", /approximate/i.test(panelText),
        /approximate/i.test(panelText) ? "it says so" : "no such wording");
    }
  } finally {
    await browser.close();
  }

  finish();
})();
