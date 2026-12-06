import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { packager } from "@electron/packager";

const platform = process.argv[2];
if (!["win32", "darwin"].includes(platform)) throw new Error("Choose win32 or darwin.");
if (platform === "darwin" && process.platform !== "darwin") throw new Error("Build the macOS desktop bundle on a Mac.");

const dir = fileURLToPath(new URL("../", import.meta.url));
const { productName, version } = JSON.parse(await fs.readFile(path.join(dir, "package.json"), "utf8"));
const config = {
  dir,
  name: productName,
  platform,
  arch: platform === "win32" ? "x64" : process.arch,
  out: path.join(dir, "dist", "v" + version),
  asar: true,
  overwrite: true,
  prune: false,
  ignore: [
    /^\/(?:node_modules|dist|Checks|Sources|\.git|\.build)(?:\/|$)/,
    /^\/desktop\/.*\.test\.(?:cjs|mjs)$/,
    /^\/Event Photo Booth\.app(?:\/|$)/,
  ],
};

if (platform === "darwin") {
  config.icon = path.join(dir, "Resources", "AppIcon.icns");
  config.appBundleId = "com.eventphotobooth.desktop";
  // The macOS camera discovery process may run in an Electron helper.
  const cameraInfo = {
    NSCameraUsageDescription: "Event Photo Booth uses your selected camera to take event photos.",
    NSCameraUseContinuityCameraDeviceType: true,
  };
  config.extendInfo = cameraInfo;
  config.extendHelperInfo = cameraInfo;
}

for (const bundle of await packager(config)) console.log(bundle);
