import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { build, type Rollup } from "vite";

const configFile = join(dirname(fileURLToPath(import.meta.url)), "vite.config.ts");

const SMALL_FONTS = {
  "small.woff2": ["woff2", 1],
  "small.woff": ["woff", 2],
  "small.ttf": ["truetype", 3],
  "small.otf": ["opentype", 4],
  "small.eot": ["embedded-opentype", 5],
  "upper.WOFF2": ["woff2", 6],
} as const;

const SMALL_ASSETS = {
  ...Object.fromEntries(Object.entries(SMALL_FONTS).map(([name, [, fill]]) => [name, fill])),
  "small.png": 7,
};

const INDEX_HTML = `<!doctype html>
<html>
  <head><link rel="stylesheet" href="./style.css" /></head>
  <body></body>
</html>
`;

const STYLE_CSS = `@font-face {
  font-family: "Small";
  src: ${Object.entries(SMALL_FONTS)
    .map(([name, [format]]) => `url("./${name}") format("${format}")`)
    .join(", ")};
}
body {
  font-family: "Small";
  background-image: url("./small.png");
}
`;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "vite-config-test-"));
  writeFileSync(join(root, "index.html"), INDEX_HTML);
  writeFileSync(join(root, "style.css"), STYLE_CSS);
  for (const [name, fill] of Object.entries(SMALL_ASSETS)) {
    writeFileSync(join(root, name), Buffer.alloc(48, fill));
  }
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Builds the fixture in `root` with the app's Vite config, without writing to disk.
 * @returns the emitted chunks and assets.
 */
async function buildFixture(): Promise<(Rollup.OutputChunk | Rollup.OutputAsset)[]> {
  const result = await build({
    configFile,
    root,
    logLevel: "silent",
    build: { write: false, emptyOutDir: false },
  });
  const outputs = Array.isArray(result) ? result : [result];
  return outputs.flatMap((output) => ("output" in output ? output.output : []));
}

/**
 * The text of the emitted CSS files of `files`, joined.
 * @returns the CSS source of every emitted `.css` asset.
 */
function emittedCss(files: (Rollup.OutputChunk | Rollup.OutputAsset)[]): string {
  return files
    .filter((file): file is Rollup.OutputAsset => file.type === "asset" && file.fileName.endsWith(".css"))
    .map((file) => (typeof file.source === "string" ? file.source : Buffer.from(file.source).toString()))
    .join("\n");
}

describe("the production build", () => {
  it("emits a font under 4 KB as a file and never inlines it as a data URL", async () => {
    const files = await buildFixture();
    const css = emittedCss(files);

    expect(css).not.toMatch(/data:(?!image\/png)/);
    expect(
      files.map((file) => file.fileName).filter((name) => /\.(woff2?|ttf|otf|eot)$/i.test(name)),
    ).toHaveLength(Object.keys(SMALL_FONTS).length);
  }, 30_000);

  it("still inlines an image under 4 KB as a data URL", async () => {
    const files = await buildFixture();

    expect(emittedCss(files)).toContain("data:image/png");
  }, 30_000);
});
