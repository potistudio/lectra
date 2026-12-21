// Run `tauri dev` as a second instance next to an installed Lectra without touching its data:
// the database, recordings and settings go to a separate folder (LECTRA_DATA_DIR), and on
// Windows WebView2 gets its own profile so the two apps' localStorage stays apart.
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

const dataDir =
  process.env.LECTRA_DATA_DIR ||
  (process.platform === "win32"
    ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "lectra-dev-instance")
    : join(homedir(), ".lectra-dev-instance"));

const env = { ...process.env, LECTRA_DATA_DIR: dataDir };
if (process.platform === "win32" && !env.WEBVIEW2_USER_DATA_FOLDER) {
  env.WEBVIEW2_USER_DATA_FOLDER = join(dataDir, "EBWebView");
}

console.log(`[dev:isolated] LECTRA_DATA_DIR=${dataDir}`);
const child = spawn("pnpm", ["tauri", "dev", ...process.argv.slice(2)], {
  env,
  stdio: "inherit",
  shell: process.platform === "win32",
});
child.on("exit", (code) => process.exit(code ?? 1));
