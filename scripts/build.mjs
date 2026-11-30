import { build, context } from "esbuild";
import { access, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = resolve(root, "dist");
const watching = process.argv.includes("--watch");
const monitoringAgent = "packages/monitoring-agent";
const monitoringCapture = monitoringAgent + "/src/content/monitoring-capture.ts";
const monitoringTab = monitoringAgent + "/public/monitoring-tab.html";

await access(resolve(root, monitoringCapture)).catch(() => {
  throw new Error("Initialize packages/monitoring-agent with git submodule update --init --recursive.");
});

const common = {
  absWorkingDir: root,
  bundle: true,
  platform: "browser",
  target: "firefox140",
  format: "iife",
  outdir: dist,
  entryNames: "[name]",
  logLevel: "info",
  minify: !watching,
  define: {
    "process.env.NODE_ENV": JSON.stringify(
      watching ? "development" : "production",
    ),
  },
};

const configs = [
  {
    ...common,
    metafile: true,
    entryPoints: {
      background: "src/background/index.ts",
      content: "src/content/index.ts",
    },
  },
  {
    ...common,
    jsx: "automatic",
    format: "esm",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    metafile: true,
    entryPoints: {
      "pdf-reader": "src/pdf-reader/bootstrap.ts",
      sidepanel: "src/sidepanel/main.tsx",
      popup: "src/popup/main.tsx",
      options: "src/options/main.tsx",
    },
  },
  {
    ...common,
    metafile: true,
    entryPoints: {
      core: "src/shared/domain/core.js",
      picker: "src/content/picker.ts",
      "selector-highlights": "src/content/selector-highlights.ts",
      "import-review-highlights": "src/content/import-review-highlights.ts",
      "monitoring-capture": monitoringCapture,
      "archive-launch": "src/background/archive-launch.ts",
      "evidence-locator": "src/content/evidence-locator.ts",
    },
  },
];

async function writeStaticFiles() {
  await mkdir(dist, { recursive: true });
  await cp(resolve(root, "public"), dist, { recursive: true });
  await cp(resolve(root, monitoringTab), resolve(dist, "monitoring-tab.html"));
  await cp(resolve(root, "manifest.json"), resolve(dist, "manifest.json"));
  await cp(
    resolve(root, "src/sidepanel/styles.css"),
    resolve(dist, "sidepanel.css"),
  );
  await cp(
    resolve(root, "src/pdf-reader/styles.css"),
    resolve(dist, "pdf-reader.css"),
  );
  await cp(resolve(root, "src/shared/ui.css"), resolve(dist, "ui.css"));
  await cp(
    resolve(root, "node_modules/pdfjs-dist/build/pdf.worker.mjs"),
    resolve(dist, "pdf.worker.mjs"),
  );

  const pages = {
    sidepanel: ["Burbot workspace", "sidepanel.css"],
    popup: ["Burbot", "ui.css"],
    options: ["Burbot options", "ui.css"],
    "pdf-reader": ["Burbot PDF Reader", "pdf-reader.css"],
  };

  for (const [name, [title, stylesheet]] of Object.entries(pages)) {
    await writeFile(
      resolve(dist, `${name}.html`),
      `<!doctype html>\n<html lang="${name === "sidepanel" ? "pl" : "en"}">\n<head>\n  <meta charset="utf-8" />\n  <meta name="viewport" content="width=device-width,initial-scale=1" />\n  <title>${title}</title>\n  <link rel="stylesheet" href="${stylesheet}" />\n</head>\n<body>\n  <div id="root"></div>\n  <script type="module" src="${name}.js"></script>\n</body>\n</html>\n`,
      "utf8",
    );
  }
}

await rm(dist, { recursive: true, force: true });
await writeStaticFiles();

if (watching) {
  const contexts = await Promise.all(configs.map((config) => context(config)));
  await Promise.all(contexts.map((ctx) => ctx.watch()));
  console.log(
    "Watching extension sources. Static files are copied at startup.",
  );
} else {
  const results = await Promise.all(configs.map((config) => build(config)));
  // Outside dist: diagnostics are not shipped inside the extension.
  await mkdir(resolve(root, ".build"), { recursive: true });
  await writeFile(
    resolve(root, ".build/pages-meta.json"),
    JSON.stringify(results[1].metafile),
  );
  await writeFile(
    resolve(root, ".build/monitoring-meta.json"),
    JSON.stringify({
      background: results[0].metafile.outputs["dist/background.js"],
      capture: results[2].metafile.outputs["dist/monitoring-capture.js"],
    }),
  );
}
