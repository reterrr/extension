import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { firefox } from "playwright";

const root = join(import.meta.dirname, "..");
const url = "https://example.org/nabor";
const quote = "Warunki dofinansowania";

test("Firefox captures rendered source, highlights the exact quote, and derives an inactive candidate", async (t) => {
  const browser = await firefox.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><meta charset="utf-8">
      <main>
        <p hidden>Tekst niewidoczny</p>
        <p id="conditions">§ 5. <strong>${quote}</strong> opisano w regulaminie.</p>
      </main>`,
    }),
  );
  await page.goto(url);
  await page.evaluate(() => {
    const listeners = new Set();
    window.browser = {
      runtime: {
        onMessage: {
          addListener: (listener) => listeners.add(listener),
          removeListener: (listener) => listeners.delete(listener),
        },
      },
    };
    window.importMessage = async (message) => {
      for (const listener of listeners) {
        const response = listener(message);
        if (response !== undefined) return response;
      }
    };
  });

  for (const file of ["evidence-locator.js", "import-review-highlights.js"])
    await page.addScriptTag({ path: join(root, "dist", file) });

  const message = (payload) =>
    page.evaluate((item) => window.importMessage(item), payload);
  const text = await message({ type: "BURBOT_CAPTURE_IMPORT_SOURCE", url });
  assert.equal(text, `§ 5. ${quote} opisano w regulaminie.`);
  assert.equal(
    await message({
      type: "BURBOT_CAPTURE_IMPORT_SOURCE",
      url: url + "?other=1",
    }),
    null,
  );
  const capture = (context = {}, sourceUrl = url) =>
    message({
      type: "BURBOT_MATERIALIZE_IMPORT_EVIDENCE",
      items: [
        {
          key: "terms",
          objectId: "recruitment",
          field: "funding_conditions",
          sourceUrl,
          strict: true,
          draft: true,
          quote: { exact: quote, prefix: "", suffix: "", ...context },
        },
      ],
    });
  const result = await capture();
  assert.equal(result.locators.length, 1);
  const locator = result.locators[0];
  assert.equal(locator.rawValue, quote);
  assert.equal(locator.draftVersion.status, "draft");
  assert.ok(locator.draftVersion.recipes[0].parts[0].locators.length);
  assert.equal((await capture({}, url + "?other=1")).locators.length, 0);

  const highlight = (context = {}) =>
    message({
      type: "BURBOT_SHOW_IMPORT_REVIEW_HIGHLIGHTS",
      highlights: [
        {
          id: "terms",
          colorKey: "funding_conditions",
          exact: quote,
          prefix: "",
          suffix: "",
          strict: true,
          ...context,
        },
      ],
      focusId: "terms",
    });
  await highlight();
  const marker = page.locator('[data-burbot-import-review-highlight="terms"]');
  await marker.waitFor();
  const matchesText = () =>
    page.evaluate(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector("#conditions strong"));
      const expected = range.getBoundingClientRect();
      const actual = document
        .querySelector('[data-burbot-import-review-highlight="terms"]')
        .getBoundingClientRect();
      return (
        Math.abs(actual.left - expected.left) < 1 &&
        Math.abs(actual.width - expected.width) < 1
      );
    });
  assert.equal(await matchesText(), true);

  await page.locator("main").evaluate((element, value) => {
    const repeated = document.createElement("p");
    repeated.textContent = "Wstęp. " + value + " opisano wcześniej.";
    element.prepend(repeated);
  }, quote);
  assert.equal((await capture()).locators.length, 0);
  await highlight();
  assert.equal(await marker.count(), 0);
  const selected = await capture({ prefix: "§ 5." });
  assert.equal(selected.locators.length, 1);
  await highlight({ prefix: "§ 5." });
  await marker.waitFor();
  assert.equal(await matchesText(), true);
  assert.deepEqual(errors, []);
});

function pdfFixture() {
  const stream = (text) => {
    const content = `BT /F1 14 Tf 10 70 Td (${text}) Tj ET\n`;
    return `<< /Length ${content.length} >>\nstream\n${content}endstream`;
  };
  const page = (contents) =>
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Resources << /Font << /F1 5 0 R >> >> /Contents ${contents} 0 R >>`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    page(6),
    page(7),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("Warunki pierwszej strony"),
    stream("maksymalnie 80%"),
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(
    `${pdf}xref\n0 8\n0000000000 65535 f \n` +
      offsets
        .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
        .join("") +
      `trailer\n<< /Size 8 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`,
  );
}

test("Firefox reads bounded PDF content and records actual page ranges", async (t) => {
  const { build } = await import("esbuild");
  const source = await build({
    stdin: {
      resolveDir: root,
      contents:
        'import { createBrowserSourceReader } from "./src/sidepanel/aiImportSources.ts"; window.readSource = createBrowserSourceReader();',
    },
    bundle: true,
    write: false,
    format: "iife",
    logLevel: "silent",
  });
  const browser = await firefox.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pdfUrl = "https://example.org/attachments/42";
  const workerUrl = "https://example.org/pdf.worker.mjs";
  const tab = {
    id: 8,
    url: pdfUrl,
    active: true,
    status: "complete",
    cookieStoreId: "firefox-default",
  };
  await page.route(url, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: "<!doctype html><body>Source test</body>",
    }),
  );
  await page.route(pdfUrl, (route) =>
    route.fulfill({ contentType: "application/pdf", body: pdfFixture() }),
  );
  await page.route(workerUrl, (route) =>
    route.fulfill({
      contentType: "text/javascript",
      path: join(root, "dist", "pdf.worker.mjs"),
    }),
  );
  await page.goto(url);
  await page.evaluate(
    ({ tab, workerUrl }) => {
      window.browser = {
        runtime: { getURL: () => workerUrl },
        tabs: { query: async () => [tab], get: async () => tab },
      };
    },
    { tab, workerUrl },
  );
  await page.addScriptTag({ content: source.outputFiles[0].text });
  const observed = await page.evaluate(
    (url) => window.readSource(url, "PDF"),
    pdfUrl,
  );
  assert.equal(observed.url, pdfUrl);
  assert.equal(observed.type, "PDF");
  assert.match(observed.snapshot.contentHash, /^[a-f0-9]{64}$/);
  assert.ok(Number.isFinite(Date.parse(observed.snapshot.capturedAt)));
  assert.equal(observed.snapshot.pages.length, 2);
  const { start, end } = observed.snapshot.pages[1];
  assert.equal(
    Array.from(observed.snapshot.text).slice(start, end).join(""),
    "maksymalnie 80%",
  );
  assert.equal(
    await page.evaluate(() =>
      window.readSource("http://127.0.0.1/private.pdf", "PDF"),
    ),
    null,
  );
  assert.equal(
    await page.evaluate(
      (url) => window.readSource(url + "?not-open=1", "PDF"),
      pdfUrl,
    ),
    null,
  );
});

test("the sidepanel imports URL evidence and allows the reviewer to omit and restore a value", async (t) => {
  const { readFile } = await import("node:fs/promises");
  const { installBrowserMock, reviewRuntime, state } =
    await import("./helpers/workspace-browser.mjs");
  const browser = await firefox.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const types = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
  };
  await page.route("https://burbot.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const type = types[path.slice(path.lastIndexOf("."))];
    if (!type) return route.fulfill({ status: 404 });
    return route.fulfill({ contentType: type, path: join(root, "dist", path) });
  });
  const seed = JSON.stringify(state);
  await page.addInitScript({
    content: `
    ${reviewRuntime.outputFiles[0].text}
    (${installBrowserMock.toString()})(${seed});
    browser.tabs.query = async () => [{ id: 1, windowId: 1, active: true, status: "complete", url: ${JSON.stringify(url)} }];
    browser.tabs.get = async () => (await browser.tabs.query())[0];
    browser.tabs.sendMessage = async (_, message) => message.type === "BURBOT_CAPTURE_IMPORT_SOURCE"
      ? "📍 " + ${JSON.stringify(quote)} + "." : { ok: true };
  `,
  });
  await page.goto("https://burbot.test/sidepanel.html");
  await page.keyboard.press("Alt+3");
  await page.waitForSelector(".import-review-shell");
  const example = JSON.parse(
    await readFile(join(root, "examples/ai-import-v1.example.json"), "utf8"),
  );
  const recruitment = example.objects.find((row) => row.type === "recruitment");
  recruitment.data.funding_conditions = quote;
  recruitment.evidence.funding_conditions[0].quote = quote;
  await page.locator("#import-file").setInputFiles({
    name: "ai-import.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(example)),
  });
  await page.getByRole("button", { name: /1\/2026/ }).click();
  const verified = page
    .locator('[data-evidence-status="resolved"]')
    .filter({ hasText: quote });
  await verified.waitFor();
  assert.equal(await verified.getAttribute("data-value-status"), "verified");
  assert.ok(
    await page.locator('[data-evidence-status="reference_only"]').count(),
  );
  const comparison = page.getByRole("heading", { name: "Porównanie zmian" });
  const original = page.locator(".import-review-original > summary");
  await comparison.waitFor();
  await original.click();
  await page
    .getByRole("region", { name: "Geografia" })
    .getByText("Obejmuje · lubuskie")
    .waitFor();
  const field = page.locator('[data-review-field="funding_conditions"]');
  await field.getByRole("button", { name: /Pomiń wartość/ }).click();
  await field.getByRole("button", { name: /Przywróć/ }).waitFor();
  await verified.getByText(/Pominięte przy zatwierdzeniu/).waitFor();
  await field.getByRole("button", { name: /Przywróć/ }).click();
  await field.getByRole("button", { name: /Pomiń wartość/ }).waitFor();
  await page
    .locator(".import-review-list")
    .getByRole("button", { name: /Przykładowy operator/ })
    .click();
  await comparison.waitFor();
  await original.click();
  await page
    .getByRole("region", { name: "Kontakty" })
    .getByText("biuro@example.org")
    .waitFor();
});
