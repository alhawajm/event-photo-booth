const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, protocol, session, ShareMenu, shell, systemPreferences } = require("electron");
const { PhotoLibrary } = require("./library.cjs");
const { PrintJobs, inspectPrintImage, MAX_PRINT_BYTES } = require("./print-jobs.cjs");
const { armTetherFolder, waitForTetherPhoto } = require("./tether.cjs");

const appUrl = "booth://app/index.html";
const printUrl = "booth://app/print.html";
const maxImageBytes = 32 * 1024 * 1024;
const resources = path.join(__dirname, "..", "Resources");
const staticFiles = new Map([
  ["/index.html", "text/html; charset=utf-8"],
  ["/styles.css", "text/css; charset=utf-8"],
  ["/renderer.mjs", "text/javascript; charset=utf-8"],
  ["/camera-devices.mjs", "text/javascript; charset=utf-8"],
  ["/camera-quality.mjs", "text/javascript; charset=utf-8"],
  ["/composition.mjs", "text/javascript; charset=utf-8"],
  ["/template-stage.mjs", "text/javascript; charset=utf-8"],
  ["/workflow.mjs", "text/javascript; charset=utf-8"],
  ["/print.html", "text/html; charset=utf-8"],
  ["/print.css", "text/css; charset=utf-8"],
  ["/print.mjs", "text/javascript; charset=utf-8"],
]);

protocol.registerSchemesAsPrivileged([{
  scheme: "booth",
  privileges: { standard: true, secure: true, supportFetchAPI: true },
}]);

let mainWindow;
let library;
let printJobs;
let printing = false;
let activePrintRequest;
let tetherFolder = null;
let tetherCapture;
const shareMenus = new Set();
const airDropUnavailable = "AirDrop is available on macOS. Use Share or Export on Windows.";
const airDropChooser = "Choose AirDrop in the macOS sharing menu.";
const printImages = new Map();

function mediaUrl(kind, id, name) {
  return "booth://app/media/" + kind + "/" + encodeURIComponent(id) + "/" + encodeURIComponent(name);
}

function withPhotoUrl(eventId, shot) {
  return { ...shot, url: mediaUrl("photo", eventId, shot.id) };
}

function response(data, type) {
  return new Response(data, { headers: { "Content-Type": type, "Cache-Control": "no-store" } });
}

async function serve(request) {
  const url = new URL(request.url);
  if (url.host !== "app" || request.method !== "GET") return new Response(null, { status: 404 });
  const printMatch = /^\/print-image\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i.exec(url.pathname);
  if (printMatch) {
    const image = printImages.get(printMatch[1]);
    return image ? response(image.data, image.mimeType) : new Response(null, { status: 404 });
  }
  const type = staticFiles.get(url.pathname);
  if (type) {
    return response(await fs.readFile(path.join(__dirname, url.pathname.slice(1))), type);
  }
  const match = /^\/media\/(photo|artwork)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!match) return new Response(null, { status: 404 });
  try {
    const [, kind, rawId, rawName] = match;
    const id = decodeURIComponent(rawId);
    const name = decodeURIComponent(rawName);
    const file = kind === "photo" ? await library.photoPath(id, name) : await library.artworkPath(id, name);
    return response(await readImage(file), /\.png$/i.test(file) ? "image/png" : "image/jpeg");
  } catch {
    return new Response(null, { status: 404 });
  }
}

async function readImage(file) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > maxImageBytes) throw new Error("Choose an image under 32 MB.");
  return fs.readFile(file);
}

function imageBytes(bytes) {
  if (!(bytes instanceof ArrayBuffer) || !bytes.byteLength || bytes.byteLength > maxImageBytes) {
    throw new Error("Choose a readable image under 32 MB.");
  }
  return Buffer.from(bytes);
}

function decodeImage(data) {
  const image = nativeImage.createFromBuffer(data);
  if (image.isEmpty()) throw new Error("The image could not be decoded.");
  const { width, height } = image.getSize();
  if (width * height > 100_000_000) throw new Error("Choose an image under 100 megapixels.");
  return image;
}

function jpeg(data) {
  if (data[0] !== 0xff || data[1] !== 0xd8) throw new Error("The image must be a JPEG.");
  decodeImage(data);
  return data;
}

function printImage(data) {
  inspectPrintImage(data);
  decodeImage(data);
  return data;
}

function printImageBytes(bytes) {
  if (!(bytes instanceof ArrayBuffer) || bytes.byteLength < 4 || bytes.byteLength > MAX_PRINT_BYTES) {
    throw new Error("Choose a print image under 160 MiB.");
  }
  return printImage(Buffer.from(bytes));
}

function settingsFile() {
  return path.join(app.getPath("userData"), "desktop-settings.json");
}

async function readSettings() {
  try {
    return JSON.parse(await fs.readFile(settingsFile(), "utf8")) ?? {};
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return {};
  }
}

function configuredFolder(value) {
  return typeof value === "string" && path.isAbsolute(value) ? value : null;
}

async function writeSettings(update) {
  const current = await readSettings();
  await fs.writeFile(settingsFile(), JSON.stringify({ ...current, ...update }));
}

async function eventList() {
  return { events: await library.listEvents(), libraryPath: library.root };
}

function handlers() {
  return {
    listEvents: eventList,
    async chooseLibrary() {
      if (printing) throw new Error("Finish the current print request before changing libraries.");
      if (tetherCapture) throw new Error("Finish the current camera capture before changing libraries.");
      const result = await dialog.showOpenDialog(mainWindow, {
        title: "Choose Event Photo Booth Library",
        defaultPath: library.root,
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled) return null;
      const next = new PhotoLibrary(result.filePaths[0]);
      const events = await next.listEvents();
      await writeSettings({ libraryPath: next.root });
      library = next;
      printJobs = new PrintJobs(next);
      return { events, libraryPath: next.root };
    },
    async revealLibrary() {
      await library.listEvents();
      const error = await shell.openPath(library.root);
      if (error) throw new Error(error);
    },
    createEvent: (name) => library.createEvent(name),
    renameEvent: (id, name) => library.renameEvent(id, name),
    async getEvent(id) {
      const state = await library.getEvent(id);
      return {
        ...state,
        shots: state.shots.map((shot) => withPhotoUrl(state.event.id, shot)),
        retainedShots: state.retainedShots.map((shot) => withPhotoUrl(state.event.id, shot)),
        artworkUrl: state.event.template.frame ? mediaUrl("artwork", state.event.id, state.event.template.frame) : null,
      };
    },
    saveTemplate: (id, template) => library.saveTemplate(id, template),
    saveDraft: (id, draft) => library.saveDraft(id, draft),
    async capture(id, bytes) {
      return withPhotoUrl(id, await library.savePhoto(id, jpeg(imageBytes(bytes)), { source: "captured" }));
    },
    getTetherFolder: () => tetherFolder,
    async chooseTetherFolder() {
      if (tetherCapture) throw new Error("Finish the current camera capture before changing the save folder.");
      const result = await dialog.showOpenDialog(mainWindow, {
        title: "Choose the Sony Remote JPEG save folder",
        defaultPath: tetherFolder ?? app.getPath("pictures"),
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled) return null;
      const folder = await fs.realpath(result.filePaths[0]);
      await writeSettings({ tetherFolder: folder });
      tetherFolder = folder;
      return folder;
    },
    async armTetherCapture(id) {
      if (!tetherFolder) throw new Error("Choose the Sony Remote JPEG save folder first.");
      if (tetherCapture) throw new Error("A Sony Remote capture is already waiting for a JPEG.");
      const controller = new AbortController();
      const pending = { id, controller, sourceLibrary: library };
      tetherCapture = pending;
      try {
        pending.folder = await armTetherFolder(tetherFolder);
        return !controller.signal.aborted;
      } catch (error) {
        throw new Error("Could not open the Sony Remote save folder. Choose the folder again.", { cause: error });
      } finally {
        if (!pending.folder || controller.signal.aborted) {
          if (tetherCapture === pending) tetherCapture = null;
        }
      }
    },
    async receiveTetherCapture() {
      const pending = tetherCapture;
      if (!pending?.folder || pending.receiving) return null;
      pending.receiving = true;
      const { id, sourceLibrary, controller: { signal } } = pending;
      try {
        const data = await waitForTetherPhoto(pending.folder, { signal, verify: jpeg, maximum: maxImageBytes });
        const { width, height } = decodeImage(data).getSize();
        return { ...withPhotoUrl(id, await sourceLibrary.savePhoto(id, data, { source: "captured" })), width, height };
      } catch (error) {
        if (signal.aborted) return null;
        throw error;
      } finally {
        if (tetherCapture === pending) tetherCapture = null;
      }
    },
    cancelTetherCapture() {
      tetherCapture?.controller.abort();
      tetherCapture = null;
    },
    async setFavorite(id, shotId, favorite) {
      return withPhotoUrl(id, await library.setFavorite(id, shotId, favorite));
    },
    async trashPhoto(id, shotId) {
      await library.trashPhoto(id, shotId, (file) => shell.trashItem(file));
    },
    async importArtwork(id, sample) {
      if (sample != null && sample !== "padel") throw new Error("Unknown sample artwork.");
      const file = sample === "padel" ? path.join(resources, "Padel A4.png") : await chooseImage("Import Template Artwork");
      if (!file) return null;
      const data = await readImage(file);
      decodeImage(data);
      const filename = await library.importArtwork(id, data);
      return { filename, url: mediaUrl("artwork", id, filename), label: sample === "padel" ? "Padel A4 · Two photos" : path.basename(file) };
    },
    async exportOriginal(id, shotId) {
      const file = await library.photoPath(id, shotId, { galleryOnly: true });
      const destination = await chooseExport("Export Original Photo", path.basename(file));
      if (!destination) return null;
      if (path.resolve(destination) !== path.resolve(file)) await fs.copyFile(file, destination);
      return destination;
    },
    async exportLayout(bytes) {
      const data = jpeg(imageBytes(bytes));
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const destination = await chooseExport("Export Current Layout", "Layout-" + stamp + ".jpg");
      if (!destination) return null;
      await fs.writeFile(destination, data);
      return destination;
    },
    async revealPhoto(id, shotId) {
      shell.showItemInFolder(await library.photoPath(id, shotId, { galleryOnly: true }));
    },
    getSharingCapabilities: () => ({
      airDrop: process.platform === "darwin",
      platform: process.platform,
      message: process.platform === "darwin" ? airDropChooser : airDropUnavailable,
    }),
    async airDropPhotos(id, shotIds) {
      if (process.platform !== "darwin") return airDropUnavailable;
      if (!Array.isArray(shotIds) || !shotIds.length || shotIds.length > 200 || new Set(shotIds).size !== shotIds.length) {
        throw new Error("Select between 1 and 200 different photos to share.");
      }
      const files = await Promise.all(shotIds.map((shotId) => library.photoPath(id, shotId, { galleryOnly: true })));
      return shareFiles(files, airDropChooser);
    },
    async airDropLayout(bytes) {
      if (process.platform !== "darwin") return airDropUnavailable;
      const file = await layoutShareFile(jpeg(imageBytes(bytes)));
      return shareFiles([file], airDropChooser);
    },
    async sharePhoto(id, shotId) {
      const file = await library.photoPath(id, shotId, { galleryOnly: true });
      if (process.platform === "darwin") return shareFiles([file]);
      clipboard.writeImage(decodeImage(await readImage(file)));
      return "Photo copied to the clipboard. Paste it into your sharing app.";
    },
    async shareLayout(bytes) {
      const data = jpeg(imageBytes(bytes));
      if (process.platform !== "darwin") {
        clipboard.writeImage(decodeImage(data));
        return "Layout copied to the clipboard. Paste it into your sharing app.";
      }
      return shareFiles([await layoutShareFile(data)]);
    },
    async exportPhotos(id, shotIds) {
      if (!Array.isArray(shotIds) || !shotIds.length || shotIds.length > 200 || new Set(shotIds).size !== shotIds.length) {
        throw new Error("Select between 1 and 200 different photos to export.");
      }
      const files = [];
      let total = 0;
      for (const shotId of shotIds) {
        const file = await library.photoPath(id, shotId, { galleryOnly: true }), info = await fs.stat(file);
        total += info.size;
        if (info.size > maxImageBytes || total > 512 * 1024 * 1024) throw new Error("Export at most 512 MB at a time, with each photo under 32 MB.");
        files.push(file);
      }
      const directory = await chooseExportFolder("Export Original Photos");
      if (!directory) return null;
      const exported = [];
      for (const file of files) exported.push(await exportUnique(directory, path.basename(file), (destination) => fs.copyFile(file, destination, constants.COPYFILE_EXCL)));
      return exported;
    },
    async exportFramed(images, filenames) {
      if (!Array.isArray(images) || !images.length || images.length > 100 || !Array.isArray(filenames) || filenames.length !== images.length) {
        throw new Error("Export between 1 and 100 framed JPEGs at a time.");
      }
      const names = filenames.map(exportFilename);
      if (images.some((image) => !(image instanceof ArrayBuffer)) || images.reduce((sum, image) => sum + image.byteLength, 0) > 256 * 1024 * 1024) {
        throw new Error("Framed exports must total no more than 256 MB.");
      }
      const data = images.map((image) => jpeg(imageBytes(image)));
      const directory = await chooseExportFolder("Export Framed Photos");
      if (!directory) return null;
      const exported = [];
      for (let i = 0; i < data.length; i++) exported.push(await exportUnique(directory, names[i], (destination) => fs.writeFile(destination, data[i], { flag: "wx", mode: 0o600 })));
      return exported;
    },
    async listPrinters(event) {
      const printers = await event.sender.getPrintersAsync();
      return printers.map(({ name, displayName, isDefault, options }) => ({ name, displayName, isDefault: isDefault ?? options?.["printer-is-default"] === "true" }));
    },
    getPrinterDetails: (event, printerName, paper) => printerDetails(event.sender, printerName, paper),
    listPrintJobs: (id) => printJobs.list(id),
    printPage: (event, bytes, paper, printerName, options) => printPage(event.sender, printImageBytes(bytes), paper, printerName, options),
    reprintJob: (event, id, jobId, printerName) => withPrintLock(null, () => printJobs.reprint(id, jobId, printerName,
      (request) => nativePrint(event.sender, { ...request, data: printImage(request.data) }))),
  };
}

async function layoutShareFile(data) {
  const directory = await fs.mkdtemp(path.join(app.getPath("temp"), "event-photo-booth-share-"));
  const file = path.join(directory, "Layout.jpg");
  await fs.writeFile(file, data, { flag: "wx", mode: 0o600 });
  return file;
}

function shareFiles(files, message = "System sharing options opened. Delivery depends on the service you choose.") {
  const menu = new ShareMenu({ filePaths: files });
  shareMenus.add(menu);
  try {
    menu.popup({ window: mainWindow, callback: () => shareMenus.delete(menu) });
  } catch (error) {
    shareMenus.delete(menu);
    throw error;
  }
  return message;
}

async function chooseExportFolder(title) {
  const result = await dialog.showOpenDialog(mainWindow, { title, properties: ["openDirectory", "createDirectory"] });
  return result.canceled ? null : fs.realpath(result.filePaths[0]);
}

function exportFilename(name) {
  if (typeof name !== "string" || name.length > 200 || !/\.jpe?g$/i.test(name) || /[<>:"/\\|?*\x00-\x1f]/.test(name)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) throw new Error("Choose a simple JPEG filename for each export.");
  return name;
}

async function exportUnique(directory, name, write) {
  name = exportFilename(name);
  const parsed = path.parse(name);
  for (let index = 1; index <= 10000; index++) {
    if ((await fs.lstat(directory)).isSymbolicLink() || path.relative(directory, await fs.realpath(directory)) !== "") {
      throw new Error("The export folder changed. Choose it again.");
    }
    const destination = path.join(directory, parsed.name + (index === 1 ? "" : "-" + index) + parsed.ext);
    try { await write(destination); return destination; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
  throw new Error("Too many files use this export name. Choose another folder.");
}

async function chooseImage(title) {
  const result = await dialog.showOpenDialog(mainWindow, {
    title, properties: ["openFile"], filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png"] }],
  });
  return result.canceled ? null : result.filePaths[0];
}

async function chooseExport(title, name) {
  const result = await dialog.showSaveDialog(mainWindow, {
    title, defaultPath: name, filters: [{ name: "JPEG image", extensions: ["jpg", "jpeg"] }],
  });
  return result.canceled ? null : result.filePath;
}

function paperMicrons(paper) {
  const { width, height } = paper ?? {};
  if (![width, height].every((value) => Number.isFinite(value) && value >= 72 && value <= 1728)) {
    throw new Error("Paper dimensions must be between 1 and 24 inches.");
  }
  return { width: Math.round(width * 25400 / 72), height: Math.round(height * 25400 / 72) };
}

async function withPrintLock(key, action) {
  if (printing) {
    if (key && key === activePrintRequest) return action();
    throw new Error("Finish the current print request before starting another.");
  }
  printing = true;
  activePrintRequest = key;
  try { return await action(); }
  finally { printing = false; activePrintRequest = null; }
}

async function printersWithTimeout(webContents, milliseconds = 3000) {
  let timer;
  try {
    return await Promise.race([
      webContents.getPrintersAsync(),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), milliseconds); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function printerDetails(webContents, printerName, paper) {
  paperMicrons(paper);
  if (typeof printerName !== "string" || !printerName) return { paperStatus: "unknown", status: "Choose a printer and confirm its paper and margins in the system print dialog." };
  const printers = await printersWithTimeout(webContents).catch(() => null);
  if (!printers) return { paperStatus: "unknown", status: "Printer details are taking too long. Confirm paper and margins in the system print dialog." };
  const printer = printers.find(({ name }) => name === printerName);
  if (!printer) return { paperStatus: "unknown", status: "The selected printer is not currently listed by the system." };
  // Electron does not expose printable margins or a portable supported-paper API.
  // Only an explicit, fully parseable IPP media-supported list is capability evidence.
  const supported = printer.options?.["media-supported"];
  if (typeof supported === "string" && supported.length <= 8192) {
    const entries = supported.replace(/[()[\]{}"']/g, "").split(/[,\s]+/).filter(Boolean);
    const sizes = entries.map((entry) => {
      const match = /(?:^|_)(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(mm|in)$/.exec(entry);
      if (!match) return null;
      const factor = match[3] === "mm" ? 72 / 25.4 : 72;
      return [Number(match[1]) * factor, Number(match[2]) * factor].sort((a, b) => a - b);
    });
    const wanted = [paper.width, paper.height].sort((a, b) => a - b);
    if (sizes.some((size) => size && Math.abs(size[0] - wanted[0]) <= 1.5 && Math.abs(size[1] - wanted[1]) <= 1.5)) {
      return { paperStatus: "verified", status: "This paper size is in the system's supported-media list. Confirm margins in the print dialog." };
    }
    if (sizes.length && sizes.every(Boolean)) return { paperStatus: "mismatch", status: "This paper size is absent from the system's supported-media list. Choose supported paper in the print dialog." };
  }
  return { paperStatus: "unknown", status: "The printer is installed. Supported paper and printable margins are not exposed; confirm them in the system print dialog." };
}

async function printPage(webContents, data, paper, printerName = "", options = {}) {
  paperMicrons(paper);
  if (!options || typeof options !== "object" || Array.isArray(options)) throw new Error("Invalid print settings.");
  if (options.eventId != null && (typeof options.eventId !== "string" || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(options.eventId))) {
    throw new Error("Invalid event ID for printing.");
  }
  if (options.silent && (!options.eventId || !options.requestId || !printerName)) throw new Error("Automatic printing requires an event, a named printer, and a stable request ID.");
  const requestId = options.requestId ?? randomUUID();
  if (typeof requestId !== "string" || !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(requestId)) throw new Error("Invalid print request ID.");
  const key = options.eventId ? `${options.eventId.toUpperCase()}/${requestId.toUpperCase()}` : null;
  return withPrintLock(key, async () => {
    const request = { ...options, requestId, printerName };
    if (options.eventId) return printJobs.submit(options.eventId, data, paper, request, (payload) => nativePrint(webContents, payload));
    // Keep the original four-argument API usable for one-off native-dialog prints.
    const copies = options.copies ?? 1;
    if (!Number.isInteger(copies) || copies < 1 || copies > 99) throw new Error("Choose between 1 and 99 copies.");
    const result = await nativePrint(webContents, { data, paper, printerName, copies, silent: false });
    return result === null ? null : {
      id: requestId.toUpperCase(), kind: "layout", title: "Layout", printerName, copies,
      submittedAt: new Date().toISOString(), status: "submitted",
    };
  });
}

async function nativePrint(webContents, request) {
  const { data, paper, copies, silent } = request;
  // IPC and PrintJobs have validated these bytes. Keep the original bitmap and
  // avoid another PNG inflate/decode while setting its transport MIME type.
  const mimeType = data[0] === 0x89 ? "image/png" : "image/jpeg";
  const pageSize = paperMicrons(paper);
  let printerName = request.printerName || "";
  if (typeof printerName !== "string" || printerName.length > 512 || /[\x00-\x1f]/.test(printerName)) throw new Error("Invalid printer name.");
  if (printerName || silent) {
    const printers = await printersWithTimeout(webContents, 5000).catch(() => null);
    if (!printers) {
      if (silent) throw new Error("Automatic print stopped because the installed printer could not be verified.");
      printerName = ""; // A human can select and verify the printer in the OS dialog.
    } else if (!printers.some(({ name }) => name === printerName)) {
      if (silent) throw new Error("The selected printer is unavailable.");
      printerName = "";
    }
  }
  if (silent && !printerName) throw new Error("Automatic printing requires an explicitly selected installed printer.");
  let printWindow;
  const imageToken = randomUUID();
  printImages.set(imageToken, { data, mimeType });
  try {
    printWindow = new BrowserWindow({ show: false, parent: mainWindow, webPreferences: { sandbox: true } });
    lockNavigation(printWindow, printUrl);
    await printWindow.loadURL(printUrl);
    const src = JSON.stringify("booth://app/print-image/" + imageToken);
    await printWindow.webContents.executeJavaScript("window.preparePage(" + src + ")");
    return await new Promise((resolve, reject) => {
      const options = { silent: silent === true, copies, printBackground: true, pageSize, margins: { marginType: "printableArea" } };
      if (printerName) options.deviceName = printerName;
      printWindow.webContents.print(options, (success, reason) => {
        if (success) resolve({ status: "submitted" });
        else if (/cancel/i.test(reason ?? "")) resolve(null);
        else reject(new Error(reason || "Windows or macOS could not submit the print job."));
      });
    });
  } finally {
    printImages.delete(imageToken);
    if (printWindow && !printWindow.isDestroyed()) printWindow.destroy();
  }
}

function lockNavigation(window, url) {
  window.webContents.on("will-navigate", (event, target) => {
    if (target !== url) event.preventDefault();
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: "Event Photo Booth",
    width: 1280, height: 820, minWidth: 780, minHeight: 590,
    backgroundColor: "#12131b",
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  if (process.platform !== "darwin") mainWindow.setMenuBarVisibility(true);
  lockNavigation(mainWindow, appUrl);
  mainWindow.on("closed", () => {
    tetherCapture?.controller.abort();
    tetherCapture = null;
    mainWindow = null;
  });
  return mainWindow.loadURL(appUrl);
}

function configureMenu() {
  const tabs = ["Camera", "Preview", "Gallery", "Template", "Print"];
  const template = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
    { label: "File", submenu: [{ role: "close" }] },
    { role: "editMenu" },
    { label: "View", submenu: tabs.map((name, index) => ({
      label: name, accelerator: `CmdOrCtrl+${index + 1}`,
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("booth:tab", name.toLowerCase());
      },
    })).concat([{ type: "separator" }, { role: "togglefullscreen" }]) },
    ...(process.platform === "darwin" ? [{ role: "windowMenu" }] : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function configurePermissions() {
  const isBooth = (contents) => contents === mainWindow?.webContents && contents.getURL() === appUrl;
  session.defaultSession.setPermissionCheckHandler((contents, permission, origin, details) =>
    permission === "media" && isBooth(contents) && origin === "booth://app" && details.mediaType !== "audio");
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mayUseCamera = permission === "media" && isBooth(contents) && details.mediaTypes?.includes("video")
      && !details.mediaTypes.includes("audio");
    if (!mayUseCamera) return callback(false);
    if (process.platform === "darwin" && systemPreferences.getMediaAccessStatus("camera") !== "granted") {
      systemPreferences.askForMediaAccess("camera").then(callback, () => callback(false));
    } else {
      callback(true);
    }
  });
}

app.whenReady().then(async () => {
  const settings = await readSettings();
  tetherFolder = configuredFolder(settings.tetherFolder);
  const libraryPath = configuredFolder(process.env.EVENT_PHOTO_BOOTH_LIBRARY) ?? configuredFolder(settings.libraryPath);
  library = new PhotoLibrary(libraryPath ?? path.join(app.getPath("pictures"), "Event Photo Booth Library"));
  printJobs = new PrintJobs(library);
  protocol.handle("booth", serve);
  configurePermissions();
  configureMenu();
  const withEvent = new Set(["listPrinters", "printPage", "getPrinterDetails", "reprintJob"]);
  for (const [method, handler] of Object.entries(handlers())) {
    ipcMain.handle("booth:" + method, (event, ...args) => {
      if (event.sender !== mainWindow?.webContents || event.senderFrame?.url !== appUrl || event.senderFrame.parent) {
        throw new Error("This window cannot access the photo booth library.");
      }
      return withEvent.has(method) ? handler(event, ...args) : handler(...args);
    });
  }
  await createWindow();
  app.on("activate", () => {
    if (!mainWindow) createWindow().catch((error) => dialog.showErrorBox("Event Photo Booth", error.message));
  });
}).catch((error) => {
  dialog.showErrorBox("Event Photo Booth could not start", error.message);
  app.exit(1);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
