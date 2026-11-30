import { build } from "esbuild";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { launch } from "../firefox.cjs";

// Native fixture control uses writable test settings. The Docker suite tests managed storage.
export async function workerFirefox() {
  const agent = resolve(import.meta.dirname, "../../packages/monitoring-agent");
  const sourceDir = await mkdtemp(join(tmpdir(), "burbot-monitoring-fixture-"));
  const addonId = "burbot-monitoring-agent@burbot.local";
  try {
    await Promise.all([
      build({
        stdin: {
          contents:
            'import { installMonitoringAgent } from "./src/background/monitoring"; installMonitoringAgent();',
          resolveDir: agent,
        },
        bundle: true,
        target: "firefox140",
        outfile: join(sourceDir, "background.js"),
      }),
      build({
        entryPoints: [join(agent, "src/content/monitoring-capture.ts")],
        bundle: true,
        target: "firefox140",
        outfile: join(sourceDir, "monitoring-capture.js"),
      }),
      cp(
        join(agent, "headless/manifest.json"),
        join(sourceDir, "manifest.json"),
      ),
      cp(
        join(agent, "public/monitoring-tab.html"),
        join(sourceDir, "monitoring-tab.html"),
      ),
    ]);
    const firefox = await launch({ sourceDir, addonId });
    return {
      ...firefox,
      close: async () => {
        try {
          await firefox.close();
        } finally {
          await rm(sourceDir, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await rm(sourceDir, { recursive: true, force: true });
    throw error;
  }
}
