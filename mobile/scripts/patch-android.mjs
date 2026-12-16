// Run after `cap add android` / `cap sync android`. Adds what a call app needs to the generated
// Android project: camera and microphone permissions, and a build that allows WebRTC audio routing.
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const manifestPath = "android/app/src/main/AndroidManifest.xml";
if (!existsSync(manifestPath)) {
  console.error(`${manifestPath} not found. Run "npm run android:add" first.`);
  process.exit(1);
}

let xml = readFileSync(manifestPath, "utf8");
const wanted = [
  '<uses-permission android:name="android.permission.CAMERA" />',
  '<uses-permission android:name="android.permission.RECORD_AUDIO" />',
  '<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />',
  '<uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />',
  '<uses-feature android:name="android.hardware.camera" android:required="false" />',
  '<uses-feature android:name="android.hardware.microphone" android:required="false" />',
];
const missing = wanted.filter((line) => !xml.includes(line.match(/android:name="([^"]+)"/)[1]));
if (missing.length) {
  xml = xml.replace(/<\/manifest>\s*$/, `    ${missing.join("\n    ")}\n</manifest>\n`);
  writeFileSync(manifestPath, xml);
  console.log(`Added ${missing.length} manifest entries.`);
} else {
  console.log("Manifest already patched.");
}
