import type { CapacitorConfig } from "@capacitor/cli";

// The app opens your BVC server inside the Android WebView, so the page, login cookie and
// WebSocket all share one origin, like a browser tab. The address is fixed at build time:
//   BVC_SERVER_URL=https://call.example.com npm run android:debug
const url = process.env.BVC_SERVER_URL?.trim().replace(/\/+$/, "");

if (!url?.startsWith("https://")) {
  throw new Error("Set BVC_SERVER_URL to the https:// address of your server (Android blocks the camera on http).");
}

const config: CapacitorConfig = {
  appId: "id.bvc.mobile",
  appName: "BVC",
  webDir: "www",
  server: {
    url,
    allowNavigation: [new URL(url).host],
    errorPath: `index.html?server=${encodeURIComponent(url)}`,
  },
};

export default config;
