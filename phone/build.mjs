// The PWA is static assets; "build" checks they exist (they are also bundled into the VS Code extension).
import { existsSync } from "node:fs";
for (const f of ["index.html", "app.js", "chat-ui.js", "chat.css", "icon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png", "favicon.png", "manifest.webmanifest", "sw.js"]) {
  if (!existsSync(new URL(`./${f}`, import.meta.url))) throw new Error(`missing phone asset: ${f}`);
}
console.log("phone assets present");
