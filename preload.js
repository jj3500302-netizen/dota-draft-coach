const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("desktop", {
  setPin: (on) => ipcRenderer.send("pin", on),
  setOpacity: (v) => ipcRenderer.send("opacity", v),
  setMode: (mode) => ipcRenderer.send("mode", mode),
  copy: (text) => ipcRenderer.send("copy", text),
  gsiSetup: () => ipcRenderer.invoke("gsi-setup"),
  hudLive: (on) => ipcRenderer.send("hud-live", on),
  hudMouse: (inside) => ipcRenderer.send("hud-mouse", inside),
  hudToggleMain: () => ipcRenderer.send("hud-toggle-main"),
  onHotkey: (cb) => ipcRenderer.on("hotkey", (_e, k) => cb(k)),
  timersLive: (on) => ipcRenderer.send("timers-live", on),
  timersMouse: (inside) => ipcRenderer.send("timers-mouse", inside),
  timersSize: (w) => ipcRenderer.send("timers-size", w),
  timersSide: (side) => ipcRenderer.send("timers-side", side),
  minimize: () => ipcRenderer.send("minimize"),
  close: () => ipcRenderer.send("close"),
});
