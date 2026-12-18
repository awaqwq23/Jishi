/* eslint-disable @typescript-eslint/no-require-imports */
const { app, BrowserWindow, ipcMain, Menu, net, Notification, screen, session, shell, Tray } = require("electron");
const { createSystemNotifier } = require('./system-notifier.cjs');
const { createDesktopSettings } = require('./desktop-settings.cjs');
const { installOfflineShell } = require('./offline-shell.cjs');
const path = require("node:path");
const fs = require('node:fs');
const config = require(path.join(__dirname, "app-config.json"));
const { resolveAppUrl, uniqueUrls } = require(path.join(__dirname, "host-resolver.cjs"));
const { createUpdateDownloader, safeRequest } = require(path.join(__dirname, "update-downloader.cjs"));
const { createReminderStore } = require(path.join(__dirname, "reminder-store.cjs"));

const APP_URLS = uniqueUrls([process.env.JISHI_WEB_URL, config.webUrl, ...(config.fallbackUrls || [])]);
const APP_ORIGINS = [...new Set(APP_URLS.map((url) => new URL(url).origin))];
const NOTIFICATION_SMOKE = process.argv.includes('--jishi-notification-smoke-test');
const SMOKE_TEST = NOTIFICATION_SMOKE || process.argv.includes("--jishi-smoke-test");
let downloadHandlerInstalled = false;
let reminderStore;
const backgroundLaunch = process.argv.includes('--background-reminders');
let tray;
let mainWindow;
let isQuitting = false;
let updateDownloader;
let systemNotifier;
let desktop;
const desktopNotifications = new Set();

app.setAppUserModelId("cn.jishi.todo");
if (!SMOKE_TEST && !app.requestSingleInstanceLock()) app.exit(0);
app.on('second-instance', () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); } else void openWindow(); });

function showDesktopReminder(item, onClick) {
  const area = screen.getPrimaryDisplay().workArea;
  const popup = new BrowserWindow({ width: 360, height: 150, x: area.x + area.width - 380, y: area.y + area.height - 170, show: false, alwaysOnTop: true, skipTaskbar: true, autoHideMenuBar: true, resizable: false, title: '拾光记事提醒', webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  desktopNotifications.add(popup);
  popup.on('closed', () => desktopNotifications.delete(popup));
  popup.on('focus', onClick);
  const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>body{font:15px sans-serif;background:#f4f0e8;color:#302d28;margin:16px}p{line-height:1.5;overflow-wrap:anywhere}</style><strong>${escape(item.title)}</strong><p>${escape(item.body)}</p>`;
  return popup.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => { popup.showInactive(); setTimeout(() => { if (!popup.isDestroyed()) popup.close(); }, 30000); });
}

function showNativeNotification(window, title, body, key = `message:${Date.now()}`) {
  if (!systemNotifier) return Promise.reject(new Error('Notification service not ready'));
  return systemNotifier.notify({ title: String(title), body: String(body), key: String(key) }, () => { if (window && !window.isDestroyed()) { window.show(); window.focus(); } });
}

function syncNativeReminders(window, payload) {
  try { reminderStore?.sync(String(payload)); }
  catch { window?.webContents.send('jishi:reminder-error'); }
}

function isTrustedSender(event) {
  try { return APP_ORIGINS.includes(new URL(event.senderFrame.url).origin); } catch { return false; }
}

function sendDownloadState(state) {
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send("jishi:update-download", state);
}

function parseTrustedUpdate(payload) {
  const request = safeRequest(JSON.parse(String(payload)));
  if (!APP_ORIGINS.includes(new URL(request.url).origin)) throw new Error("更新下载来源不受信任");
  return request;
}

function createWindow(appUrl) {
  const window = new BrowserWindow({
    width: 1180, height: 780, minWidth: 760, minHeight: 560,
    backgroundColor: "#f4f0e8", title: "拾光记事",
    autoHideMenuBar: true,
    show: !backgroundLaunch || !tray,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, preload: path.join(__dirname, "preload.cjs") },
  });
  mainWindow = window;
  window.webContents.setUserAgent(`${window.webContents.getUserAgent()} JishiWindows/${app.getVersion()}`);
  if (!downloadHandlerInstalled) {
    downloadHandlerInstalled = true;
    window.webContents.session.on("will-download", (_event, item) => {
      item.once("done", (_downloadEvent, state) => {
        if (state === "completed") shell.showItemInFolder(item.getSavePath());
      });
    });
  }
  void window.loadURL(appUrl);
  window.on("close", (event) => {
    if (isQuitting) return;
    event.preventDefault();
    if (desktop.settings.quitOnClose) setImmediate(quitApplication);
    else if (tray) window.hide();
    else window.minimize();
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (APP_ORIGINS.includes(new URL(url).origin)) return { action: "allow" };
    void shell.openExternal(url); return { action: "deny" };
  });
}

function quitApplication() {
  if (updateDownloader?.isActive()) {
    mainWindow.show();
    void showNativeNotification(mainWindow, "更新仍在下载", "下载完成并校验后才能完全退出。").catch(() => {});
    return;
  }
  isQuitting = true;
  app.quit();
}

async function installTray() {
  const icon = await app.getFileIcon(process.execPath, { size: "small" });
  tray = new Tray(icon);
  tray.setToolTip("拾光记事");
  const showWindow = () => { if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus(); } };
  tray.on("click", showWindow);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "打开拾光记事", click: showWindow },
    { type: "separator" },
    { label: "退出", click: quitApplication },
  ]));
}

async function openWindow() {
  const lastSiteFile = path.join(app.getPath('userData'), 'last-site.json');
  let lastSite = APP_URLS[0];
  try { const saved = JSON.parse(fs.readFileSync(lastSiteFile, 'utf8')); if (APP_URLS.includes(saved.url)) lastSite = saved.url; } catch { /* First installation uses the configured primary. */ }
  try {
    const appUrl = await resolveAppUrl([lastSite, ...APP_URLS], net.fetch, 1500);
    if (SMOKE_TEST) { console.log(`JISHI_RESOLVED_URL=${appUrl}`); app.quit(); return; }
    fs.mkdirSync(path.dirname(lastSiteFile), { recursive: true });
    fs.writeFileSync(lastSiteFile, JSON.stringify({ url: appUrl }));
    createWindow(appUrl);
  } catch (error) {
    if (SMOKE_TEST) { console.error(error); app.exit(1); return; }
    createWindow(lastSite);
  }
}

ipcMain.on("jishi:notify", (event, title, body, key) => { if (isTrustedSender(event)) void showNativeNotification(BrowserWindow.fromWebContents(event.sender), title, body, key).catch(() => event.sender.send('jishi:reminder-error')); });
ipcMain.handle("jishi:notify-confirmed", (event, title, body, key) => { if (!isTrustedSender(event)) return false; return showNativeNotification(BrowserWindow.fromWebContents(event.sender), title, body, key); });
ipcMain.on("jishi:sync-reminders", (event, payload) => { if (isTrustedSender(event)) syncNativeReminders(BrowserWindow.fromWebContents(event.sender), payload); });
ipcMain.on('jishi:clear-reminders', (event) => { if (isTrustedSender(event)) reminderStore?.clear(); });
ipcMain.on('jishi:background-reminders', (event, enabled) => {
  if (!isTrustedSender(event) || typeof enabled !== 'boolean' || SMOKE_TEST) return;
  if (!enabled) reminderStore?.clear();
});
ipcMain.handle("jishi:notification-permission", (event) => isTrustedSender(event) ? "granted" : "denied");
ipcMain.handle("jishi:update-download-state", (event) => isTrustedSender(event) ? updateDownloader?.getState() : { status: "failed", message: "更新页面来源不受信任" });
ipcMain.handle("jishi:update-download-start", (event, payload) => {
  if (!isTrustedSender(event) || !updateDownloader) return { status: "failed", message: "无法启动更新下载" };
  let request;
  try { request = parseTrustedUpdate(payload); }
  catch (error) { return { status: "failed", message: error instanceof Error ? error.message : "更新信息无效" }; }
  void updateDownloader.start(request);
  return updateDownloader.getState();
});

app.whenReady().then(async () => {
  if (NOTIFICATION_SMOKE) {
    try {
      const service = createSystemNotifier({ Notification, fallback: showDesktopReminder, file: path.join(app.getPath('userData'), 'smoke-notification-delivery.json') });
      const queue = createReminderStore({ file: path.join(app.getPath('userData'), 'smoke-reminders.json'), notify: item => service.notify(item) });
      queue.sync(JSON.stringify([{ key: `smoke:${Date.now()}`, title: '拾光记事提醒测试', body: '安装包的系统提醒已到时。', at: Date.now() + 1500 }]));
      await new Promise(resolve => setTimeout(resolve, 1700));
      await queue.tick();
      if (process.platform === 'win32' && ![...desktopNotifications].some(popup => popup.isVisible())) throw new Error('Desktop reminder is not visible');
      console.log('JISHI_DESKTOP_REMINDER=visible');
      await new Promise(resolve => setTimeout(resolve, 1500));
      console.log('JISHI_SCHEDULED_NOTIFICATION=accepted');
      app.quit();
    } catch (error) { console.error('JISHI_SCHEDULED_NOTIFICATION=failed'); app.exit(1); }
    return;
  }
  if (!SMOKE_TEST) installOfflineShell(session.defaultSession, APP_ORIGINS);
  if (!SMOKE_TEST) {
    desktop = createDesktopSettings(app);
    function checkDesktopSender(event) {
      if (!isTrustedSender(event) || event.sender !== mainWindow?.webContents || event.senderFrame !== event.sender.mainFrame) throw new Error('Untrusted settings request');
    }
    ipcMain.handle('jishi:desktop-settings', (event, previouslyEnabled) => {
      checkDesktopSender(event);
      return desktop.read(previouslyEnabled);
    });
    ipcMain.handle('jishi:set-desktop-setting', (event, key, value) => {
      checkDesktopSender(event);
      if (key === 'autoStart' && !app.isPackaged) throw new Error('Startup requires an installed application');
      return desktop.set(key, value);
    });
    systemNotifier = createSystemNotifier({ Notification, settings: desktop.settings, fallback: showDesktopReminder, file: path.join(app.getPath('userData'), 'reminder-delivery.json') });
    reminderStore = createReminderStore({ file: path.join(app.getPath('userData'), 'reminders.json'), notify: item => showNativeNotification(mainWindow, item.title, item.body, item.key) });
    reminderStore.restore();
    const deliver = () => { void reminderStore.tick().catch(() => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('jishi:reminder-error'); }); };
    deliver();
    setInterval(deliver, 1000);
  }
  updateDownloader = createUpdateDownloader({
    fetchImpl: net.fetch,
    stateDir: path.join(app.getPath("userData"), "update-download"),
    downloadsDir: app.getPath("downloads"),
    onState: sendDownloadState,
    onCompleted: async (savePath) => {
      await showNativeNotification(mainWindow, "拾光记事更新下载完成", "安装包已校验并保存，点击通知可返回拾光记事。");
      shell.showItemInFolder(savePath);
    },
  });
  try { await installTray(); } catch (error) { console.warn("Unable to create the system tray; using the taskbar.", error); }
  await openWindow();
  void updateDownloader.resumePending();
  app.on("activate", () => mainWindow && !mainWindow.isDestroyed() ? (mainWindow.show(), mainWindow.focus()) : void openWindow());
});
app.on("before-quit", () => { isQuitting = true; updateDownloader?.pause(); });
app.on("window-all-closed", () => { if (!tray && process.platform !== "darwin") app.quit(); });
