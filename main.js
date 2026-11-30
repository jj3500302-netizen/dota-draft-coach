// Desktop app window (Electron). Starts the Draft Coach server in-process and shows its page.
const { app, BrowserWindow, ipcMain, screen, clipboard, globalShortcut } = require("electron");
const path = require("path");

if (!app.requestSingleInstanceLock()) app.quit();
else {
  let win = null, hud = null, tmr = null, compact = false, fullBounds = null, hiddenForGame = false;
  app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

  // Compact mode starts in the empty strip at the right edge of Dota's hero-selection screen
  // (right of the hero details panel: about 196px wide on a 1920px-wide screen).
  // Once the user moves or resizes the compact window, that placement is remembered instead.
  const fs = require("fs");
  const placeFile = path.join(app.getPath("userData"), "compact-bounds.json");
  let savedCompact = null;
  try { savedCompact = JSON.parse(fs.readFileSync(placeFile, "utf8")); } catch {}
  const rememberCompact = () => {
    if (!compact || !win || win.isMinimized()) return;
    savedCompact = win.getBounds();
    try { fs.writeFileSync(placeFile, JSON.stringify(savedCompact)); } catch {}
  };
  const onScreen = (r) => screen.getAllDisplays().some((d) =>
    r.x < d.bounds.x + d.bounds.width - 40 && r.x + r.width > d.bounds.x + 40 && r.y >= d.bounds.y - 10 && r.y < d.bounds.y + d.bounds.height - 40);
  const compactBounds = () => {
    if (savedCompact && onScreen(savedCompact)) return savedCompact;
    const b = screen.getPrimaryDisplay().bounds, k = b.width / 1920;
    const width = Math.floor(196 * k), y = b.y + Math.round(178 * k);
    return { x: b.x + b.width - width - 1, y, width, height: b.y + b.height - y - Math.round(8 * k) };
  };

  app.whenReady().then(async () => {
    const gsiSetup = require("./gsi-install").installGsi();   // first run: tell Dota to report to this app
    if (app.isPackaged) {
      // the exe unpacks to a new temp folder every launch: keep matches, reports and caches in AppData instead
      const fs = require("fs");
      const dir = path.join(app.getPath("userData"), "data");
      fs.mkdirSync(dir, { recursive: true });
      const seed = path.join(__dirname, "data", "matches.jsonl"), mine = path.join(dir, "matches.jsonl");
      if (!fs.existsSync(mine) && fs.existsSync(seed)) fs.copyFileSync(seed, mine);
      process.env.DRAFTCOACH_DATA = dir;
    }
    const { ready, PORT, onTest, stopTest } = require("./server");
    await ready;
    ipcMain.handle("gsi-setup", () => gsiSetup);
    const area = screen.getPrimaryDisplay().workArea;
    const width = 440, top = 150;
    win = new BrowserWindow({
      width, height: Math.min(900, area.height - top), minWidth: 170, minHeight: 300,
      x: area.x + area.width - width, y: area.y + top,
      backgroundColor: "#05050f", title: "Draft Coach",
      frame: false, alwaysOnTop: true, autoHideMenuBar: true,
      webPreferences: { preload: path.join(__dirname, "preload.js") },
    });
    win.setAlwaysOnTop(true, "screen-saver"); // stay above a borderless-windowed game
    // keep this window out of screen captures, so it can never hide the draft bar from the reader
    win.setContentProtection(true);
    win.loadURL(`http://127.0.0.1:${PORT}/`);

    // In a match: a tiny see-through window with the live numbers and the pop-up alerts.
    // It is click-through except over its strip, and never takes focus away from the game.
    let testNow = null, testScreen = null;   // test mode state from the server, and its pretend game screen
    const hudFile = path.join(app.getPath("userData"), "hud-pos.json");
    const pb = screen.getPrimaryDisplay().bounds, hk = pb.width / 1920;
    let hudPos = { x: pb.x + pb.width - 330, y: pb.y + Math.round(70 * hk) };
    try { const p = JSON.parse(fs.readFileSync(hudFile, "utf8")); if (onScreen({ ...p, width: 340, height: 180 })) hudPos = p; } catch {}
    hud = new BrowserWindow({
      width: 345, height: 520, x: hudPos.x, y: hudPos.y, show: false,
      frame: false, transparent: true, resizable: false, hasShadow: false, skipTaskbar: true, focusable: false, alwaysOnTop: true,
      webPreferences: { preload: path.join(__dirname, "preload.js"), backgroundThrottling: false },
    });
    hud.setAlwaysOnTop(true, "screen-saver");
    hud.setIgnoreMouseEvents(true, { forward: true });
    hud.loadURL(`http://127.0.0.1:${PORT}/hud`);
    hud.on("moved", () => { const b = hud.getBounds(); try { fs.writeFileSync(hudFile, JSON.stringify({ x: b.x, y: b.y })); } catch {} });
    ipcMain.on("hud-live", (_e, on) => {
      // a test without the pretend game screen keeps this window open (it has the test controls)
      if (on) { hud.showInactive(); if (win.isVisible() && !(testNow && !testNow.screen)) { win.hide(); hiddenForGame = true; } }
      else { hud.hide(); if (hiddenForGame) { win.show(); hiddenForGame = false; } }
    });
    ipcMain.on("hud-mouse", (_e, inside) => hud.setIgnoreMouseEvents(!inside, { forward: true }));
    ipcMain.on("hud-toggle-main", () => { hiddenForGame = false; if (win.isVisible()) win.hide(); else win.showInactive(); });
    win.on("closed", () => app.quit());

    // Enemy glyph / buyback timers: a thin see-through row the player drags once to sit under the enemy heroes
    // in Dota's top bar. The enemy is on the left of the top bar when they are Radiant, on the right when Dire,
    // so a spot is remembered for each side.
    const tmrFile = path.join(app.getPath("userData"), "timers-pos.json");
    let tmrPos = {}, tmrSide = "dire";
    try { tmrPos = JSON.parse(fs.readFileSync(tmrFile, "utf8")); } catch {}
    // Dota's top-bar portraits start at x 546 (Radiant) / 1066 (Dire) on a 1920-wide screen, 62 px apart, and the
    // respawn times sit just under them (to y ~62), so the row goes below those; 14 = page padding + the drag grip
    const tmrDefault = (side) => ({ x: pb.x + Math.round((side === "radiant" ? 546 : 1066) * hk) - 14, y: pb.y + Math.round(62 * hk) });
    const tmrPlace = () => { const p = tmrPos[tmrSide]; const b = tmr.getBounds(); const at = p && onScreen({ ...p, width: b.width, height: b.height }) ? p : tmrDefault(tmrSide); tmr.setPosition(at.x, at.y); };
    tmr = new BrowserWindow({
      width: 440, height: 26, show: false, frame: false, transparent: true, resizable: false, hasShadow: false, skipTaskbar: true, focusable: false, alwaysOnTop: true,
      webPreferences: { preload: path.join(__dirname, "preload.js"), backgroundThrottling: false },
    });
    tmr.setAlwaysOnTop(true, "screen-saver");
    tmr.setIgnoreMouseEvents(true, { forward: true });
    tmr.loadURL(`http://127.0.0.1:${PORT}/timers`);
    tmrPlace();
    tmr.on("moved", () => { const b = tmr.getBounds(); tmrPos[tmrSide] = { x: b.x, y: b.y }; try { fs.writeFileSync(tmrFile, JSON.stringify(tmrPos)); } catch {} });
    ipcMain.on("timers-live", (_e, on) => { if (on) tmr.showInactive(); else tmr.hide(); });
    ipcMain.on("timers-mouse", (_e, inside) => tmr.setIgnoreMouseEvents(!inside, { forward: true }));
    ipcMain.on("timers-size", (_e, w) => { const b = tmr.getBounds(); tmr.setBounds({ x: b.x, y: b.y, width: Math.max(200, Math.min(900, Math.round(+w) || 440)), height: 26 }); });
    ipcMain.on("timers-side", (_e, side) => { if (side === "radiant" || side === "dire") { tmrSide = side; tmrPlace(); } });

    // Test mode: a pretend game screen (Dota's top bar drawn where Dota draws it) behind the in-game windows,
    // so they can be checked and the timer row lined up without playing. Only while a test match runs.
    const showTestScreen = (on) => {
      if (on && !testScreen) {
        const w = new BrowserWindow({
          x: pb.x, y: pb.y, width: pb.width, height: pb.height, frame: false, fullscreen: true, show: false,
          backgroundColor: "#0b0f0a", title: "Draft Coach test", autoHideMenuBar: true,
        });
        testScreen = w;
        w.loadURL(`http://127.0.0.1:${PORT}/testscreen`);
        w.once("ready-to-show", () => { if (testScreen === w) { w.show(); w.focus(); } });
        // closed by the player (Alt+F4) while the test match still runs: end the test
        w.on("closed", () => { if (testScreen !== w) return; testScreen = null; if (testNow && testNow.kind === "game" && testNow.screen) stopTest(); });
      } else if (!on && testScreen) { const w = testScreen; testScreen = null; w.destroy(); }
    };
    if (onTest) onTest((t) => { testNow = t; showTestScreen(!!(t && t.kind === "game" && t.screen)); });

    // hotkeys that work while Dota has focus: Ctrl+Alt+1-5 position, Ctrl+Alt+0 back to "read from screen", Ctrl+Alt+I item hints
    const hotkey = (k) => { for (const w of [win, hud, tmr]) if (w && !w.isDestroyed()) w.webContents.send("hotkey", k); };
    for (let i = 0; i <= 5; i++) globalShortcut.register("CommandOrControl+Alt+" + i, () => hotkey("pos" + i));
    globalShortcut.register("CommandOrControl+Alt+I", () => hotkey("hints"));
    // enemy used glyph / enemy 1-5 (left to right in the top bar) bought back
    globalShortcut.register("CommandOrControl+Alt+G", () => hotkey("eglyph"));
    for (let i = 1; i <= 5; i++) globalShortcut.register("CommandOrControl+Alt+F" + i, () => hotkey("ebb" + i));
    app.on("will-quit", () => globalShortcut.unregisterAll());

    ipcMain.on("pin", (_e, on) => win.setAlwaysOnTop(!!on, "screen-saver"));
    ipcMain.on("opacity", (_e, v) => { const o = Math.min(1, Math.max(0.3, +v || 1)); win.setOpacity(o); hud.setOpacity(o); if (tmr) tmr.setOpacity(o); });
    ipcMain.on("mode", (_e, mode) => {
      const want = mode === "compact";
      if (want === compact) return;
      if (want) { fullBounds = win.getBounds(); win.setBounds(compactBounds()); compact = true; }
      else { rememberCompact(); compact = false; if (fullBounds) win.setBounds(fullBounds); }
    });
    win.on("moved", rememberCompact);
    win.on("resized", rememberCompact);
    win.on("close", rememberCompact);
    ipcMain.on("copy", (_e, text) => clipboard.writeText(String(text).slice(0, 100)));
    ipcMain.on("minimize", () => win.minimize());
    ipcMain.on("close", () => win.close());
  });
  app.on("window-all-closed", () => app.quit());
}
