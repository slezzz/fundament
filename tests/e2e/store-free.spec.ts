/**
 * The first store package is the free product. Pro is not on any of its pages.
 * Builds its own directory so the other end-to-end tests can keep using dist/.
 */
import { test, expect, chromium, type BrowserContext, type Page, type Worker } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const packedDir = process.env.FUNDAMENT_EXTENSION_DIR;
const dist = packedDir ? resolve(packedDir) : resolve(process.cwd(), "dist-store");

function buildStoreExtension(): void {
  const env = { ...process.env, VITE_STORE_PACK: "1" } as NodeJS.ProcessEnv;
  delete env.VITE_FUNDAMENT_MARKS;
  delete env.VITE_PAY_ORIGIN;
  delete env.VITE_REPUTATION_URL;
  const built = spawnSync("npx", ["vite", "build", "--outDir", "dist-store"], {
    cwd: process.cwd(),
    env,
    encoding: "utf8",
    shell: true,
  });
  if (built.status !== 0) throw new Error(built.stderr || built.stdout || "store build failed");
}

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) files.push(...walk(path));
    else files.push(path);
  }
  return files;
}

function productWords(text: string): string[] {
  const hits: string[] = [];
  if (/(^|[^A-Za-z])Pro(?![a-z])/.test(text)) hits.push("Pro");
  if (/(^|[^A-Za-z])Upgrade(?![a-z])/.test(text)) hits.push("Upgrade");
  return hits;
}

test.describe.configure({ mode: "serial", timeout: 180_000 });

let context: BrowserContext;
let profile = "";
let origin = "";
let worker: Worker;

test.beforeAll(async () => {
  if (!packedDir) buildStoreExtension();
  const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8")) as {
    externally_connectable?: unknown;
  };
  expect(manifest.externally_connectable).toBeUndefined();
  const forbidden = ["/pay/start", "/v1/license/status", "/v1/reputation", "Pack URL must be https", "fundament-cosmetic"];
  const hits: string[] = [];
  for (const file of walk(dist)) {
    if (!file.endsWith(".js") && !file.endsWith(".json") && !file.endsWith(".html")) continue;
    const text = readFileSync(file, "utf8");
    for (const needle of forbidden) {
      if (text.includes(needle)) hits.push(`${file}: ${needle}`);
    }
  }
  expect(hits).toEqual([]);

  profile = mkdtempSync(join(tmpdir(), "fundament-store-"));
  const executablePath = process.env.FUNDAMENT_E2E_BROWSER || undefined;
  context = await chromium.launchPersistentContext(profile, {
    ...(executablePath ? { executablePath } : { channel: "chromium" }),
    headless: true,
    args: [`--disable-extensions-except=${dist}`, `--load-extension=${dist}`],
  });
  const ready = context.serviceWorkers().find((worker) => worker.url().startsWith("chrome-extension://"));
  worker = ready ?? await context.waitForEvent("serviceworker", {
    timeout: 20_000,
    predicate: (candidate) => candidate.url().startsWith("chrome-extension://"),
  });
  const id = /^chrome-extension:\/\/([^/]+)/.exec(worker.url())?.[1];
  if (!id) throw new Error(`extension worker URL was ${worker.url()}`);
  origin = `chrome-extension://${id}`;
});

test.afterAll(async () => {
  await context?.close();
  if (profile) rmSync(profile, { recursive: true, force: true });
});

async function openExtensionPage(path: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${origin}/${path}`);
  await page.waitForTimeout(400);
  return page;
}

async function expectFree(page: Page, name: string) {
  const text = await page.locator("body").innerText();
  expect(productWords(text), name).toEqual([]);
  await expect(page.locator("textarea"), name).toHaveCount(0);
  await expect(page.locator(".tier"), name).toHaveCount(0);
  await expect(page.getByText(/I already have a license|Lizenzschlüssel/i), name).toHaveCount(0);
  await expect(page.getByText(/Anonymous telemetry|Anonyme Telemetrie/i), name).toHaveCount(0);
  await expect(page.getByText(/HTTPS IOC URL|HTTPS-IOC-URL/i), name).toHaveCount(0);
  await expect(page.getByText(/Online reputation unavailable|Online-Reputation nicht verfügbar/i), name).toHaveCount(0);
}

test("the packed store build has no Pro, upgrade, or license field", async () => {
  const popup = await openExtensionPage("popup.html");
  await expectFree(popup, "popup");
  const settings = popup.getByRole("button", { name: /settings/i });
  if (await settings.count()) {
    await settings.click();
    await expectFree(popup, "popup settings");
  }
  const history = popup.getByRole("button", { name: /history/i });
  if (await history.count()) {
    await history.click();
    await expectFree(popup, "popup history");
  }

  const options = await openExtensionPage("options.html");
  await expectFree(options, "options");
  const onboarding = await openExtensionPage("onboarding.html");
  await expectFree(onboarding, "onboarding");
  for (let step = 0; step < 4; step += 1) {
    const next = onboarding.getByRole("button", { name: /continue|done/i });
    if (!(await next.count())) break;
    await expectFree(onboarding, `onboarding ${step}`);
    await next.click();
  }
  const warning = await openExtensionPage("warning.html");
  await expectFree(warning, "warning");
});

/** Sends a message the way the popup and the options page do, and returns the worker's answer. */
async function sendFromPage(page: Page, message: unknown): Promise<{ type: string; message?: string }> {
  return page.evaluate((body) => chrome.runtime.sendMessage(body), message);
}

async function enabledRulesets(): Promise<string[]> {
  return (await worker.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets())).sort();
}

async function dynamicRuleText(): Promise<string> {
  return JSON.stringify(await worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules()));
}

test("settings switches, pause, and the blocklist reach Chrome in the packed store build", async () => {
  const page = await openExtensionPage("options.html");
  const before = await enabledRulesets();
  expect(before).toContain("trackers-core");
  expect(before).not.toContain("https-upgrade-pages");

  // Switching a ruleset must not fail: the store manifest has no Pro rulesets.
  const switched = await sendFromPage(page, {
    type: "UPDATE_SETTINGS",
    patch: { trackerBlocking: false, httpsUpgradePages: true },
  });
  expect(switched.type, switched.message).toBe("SETTINGS");
  const after = await enabledRulesets();
  expect(after).not.toContain("trackers-core");
  expect(after).not.toContain("ads-extra");
  expect(after).toContain("https-upgrade-pages");

  // Pause and the user's blocklist are dynamic rules written after the rulesets.
  const paused = await sendFromPage(page, { type: "PAUSE_SITE", host: "paused.example", minutes: 5 });
  expect(paused.type, paused.message).toBe("OK");
  const blocked = await sendFromPage(page, { type: "ADD_BLOCKLIST", host: "blocked.example" });
  expect(blocked.type, blocked.message).toBe("OK");
  const rules = await dynamicRuleText();
  expect(rules).toContain("paused.example");
  expect(rules).toContain("blocked.example");

  const restored = await sendFromPage(page, {
    type: "UPDATE_SETTINGS",
    patch: { trackerBlocking: true, httpsUpgradePages: false },
  });
  expect(restored.type, restored.message).toBe("SETTINGS");
  await sendFromPage(page, { type: "RESUME_SITE", host: "paused.example" });
  await sendFromPage(page, { type: "REMOVE_BLOCKLIST", host: "blocked.example" });
  expect(await enabledRulesets()).toEqual(before);
  const cleared = await dynamicRuleText();
  expect(cleared).not.toContain("paused.example");
  expect(cleared).not.toContain("blocked.example");
});
