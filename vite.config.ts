import { defineConfig } from "vite";
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

/**
 * Whether the build may inline an asset as a `data:` URL: never for a font,
 * which the CSP only loads from the app itself; Vite's size rule otherwise.
 * @param filePath - The asset's path.
 * @returns `false` for a `.woff`, `.woff2`, `.ttf`, `.otf` or `.eot` file, any case,
 * `undefined` to defer to Vite.
 */
function inlineAsset(filePath: string): false | undefined {
  return /\.(woff2?|ttf|otf|eot)$/i.test(filePath) ? false : undefined;
}

// https://vite.dev/config/
export default defineConfig(() => ({

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host ?? false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  build: {
    assetsInlineLimit: inlineAsset,
  },
}));
