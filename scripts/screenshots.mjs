// Drives a real 2-player race against a LOCAL server and saves README screenshots.
// Usage: npm run screenshots [-- http://localhost:5182]
import puppeteer from "puppeteer-core";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const BASE = (process.argv[2] || "http://localhost:5182").replace(/\/$/, "");
if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(BASE)) {
  console.error(`Refusing to run against non-local server ${BASE} (races would hit a real leaderboard).`);
  process.exit(1);
}
const CHROME = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "docs", "screenshots");
mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const view = (v) => `#app[data-view="${v}"]`;
const shot = (page, name, opts = {}) => page.screenshot({ path: path.join(OUT, name), ...opts });

async function newPage(browser, viewport, mobile = false) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await page.setViewport({ ...viewport, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
  await page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
  return page;
}

async function setText(page, sel, text) {
  await page.waitForSelector(sel);
  await page.click(sel, { clickCount: 3 });
  await page.keyboard.press("Backspace");
  await page.type(sel, text);
}

async function passage(page) {
  await page.waitForSelector(view("race"));
  await page.waitForFunction(() => document.querySelector(".ptext") && !document.querySelector(".passage.pre"), { timeout: 15000 });
  return page.$eval(".ptext", (el) => el.textContent);
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: true,
  args: ["--no-first-run", "--no-default-browser-check"],
});

try {
  const host = await newPage(browser, { width: 1280, height: 800 });
  const guest = await newPage(browser, { width: 390, height: 844 }, true);

  // Home
  await host.goto(BASE + "/", { waitUntil: "networkidle0" });
  await setText(host, "#name", "Chae");
  await host.waitForSelector(".board");
  await shot(host, "home.png");

  // Lobby
  await Promise.all([host.waitForSelector(view("lobby")), host.click("form.stack button[type=submit]")]);
  const code = new URL(host.url()).pathname.slice(1);
  await guest.goto(`${BASE}/${code}`, { waitUntil: "networkidle0" });
  await setText(guest, "#jname", "Sam");
  await guest.keyboard.press("Enter");
  await guest.waitForSelector(view("lobby"));
  await host.waitForFunction(() => document.body.innerText.includes("Sam"));
  await sleep(500);
  await shot(host, "lobby.png", { clip: { x: 0, y: 0, width: 1280, height: 580 } });

  // Race
  await host.click("#start");
  const [text] = await Promise.all([passage(host), passage(guest)]);
  const half = Math.floor(text.length * 0.5);
  const sHalf = Math.floor(text.length * 0.45);
  let release;
  const shotsDone = new Promise((r) => (release = r));

  await host.focus(".ti");
  await guest.focus(".ti");

  const sam = (async () => {
    await guest.keyboard.type(text.slice(0, sHalf), { delay: 110 });
    await shotsDone;
    await guest.keyboard.type(text.slice(sHalf), { delay: 110 });
  })();

  const chae = (async () => {
    await host.keyboard.type(text.slice(0, half), { delay: 70 });
    // One wrong char to show the red typo state.
    const wrong = text[half] === "x" ? "q" : "x";
    await host.keyboard.type(wrong);
    await host.waitForSelector(".ptext .e:not(:empty)");
    await sleep(600); // let opponent lane / WPM settle
    await shot(host, "race.png", { clip: { x: 0, y: 0, width: 1280, height: 420 } });
    await shot(guest, "race-mobile.png", { clip: { x: 0, y: 0, width: 390, height: 400 } });
    await host.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }]);
    await sleep(300);
    await shot(host, "race-dark.png", { clip: { x: 0, y: 0, width: 1280, height: 420 } });
    await host.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]);
    await host.keyboard.press("Backspace");
    release();
    await host.keyboard.type(text.slice(half), { delay: 70 });
  })();

  await Promise.all([chae, sam]);
  await Promise.all([host.waitForSelector(view("results"), { timeout: 60000 }), guest.waitForSelector(view("results"), { timeout: 60000 })]);
  await sleep(1500); // let chart animation finish
  await shot(host, "results.png", { clip: { x: 0, y: 0, width: 1280, height: 580 } });
  await shot(guest, "results-mobile.png", { clip: { x: 0, y: 0, width: 390, height: 680 } });
  console.log("Saved screenshots to", OUT);
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await browser.close();
}
