const { contextBridge, ipcRenderer } = require("electron");

const methods = [
  "listEvents", "chooseLibrary", "revealLibrary", "createEvent", "renameEvent", "getEvent",
  "saveTemplate", "saveDraft", "capture", "setFavorite", "trashPhoto", "importArtwork",
  "getTetherFolder", "chooseTetherFolder", "armTetherCapture", "receiveTetherCapture", "cancelTetherCapture",
  "exportOriginal", "exportLayout", "listPrinters", "printPage",
  "listPrintJobs", "reprintJob", "getPrinterDetails", "sharePhoto", "shareLayout", "revealPhoto", "exportPhotos", "exportFramed",
  "getSharingCapabilities", "airDropPhotos", "airDropLayout",
];

const api = Object.fromEntries(methods.map((method) => [method, (...args) => ipcRenderer.invoke("booth:" + method, ...args)]));
api.onTab = (callback) => {
  if (typeof callback !== "function") throw new TypeError("A tab callback is required.");
  const listener = (_event, tab) => {
    if (["camera", "preview", "gallery", "template", "print"].includes(tab)) callback(tab);
  };
  ipcRenderer.on("booth:tab", listener);
  return () => ipcRenderer.removeListener("booth:tab", listener);
};
contextBridge.exposeInMainWorld("booth", api);
