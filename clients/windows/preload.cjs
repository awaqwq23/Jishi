const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("JishiNative", {
  desktopSettings(previouslyEnabled) { return ipcRenderer.invoke('jishi:desktop-settings', previouslyEnabled); },
  setDesktopSetting(key, value) { return ipcRenderer.invoke('jishi:set-desktop-setting', key, value); },
  notificationDeliveryReceipts() { return 'supported'; },
  setBackgroundReminders(enabled) { ipcRenderer.send('jishi:background-reminders', !!enabled); },
  notify(title, body, key) {
    return ipcRenderer.invoke("jishi:notify-confirmed", String(title), String(body), String(key));
  },
  requestNotificationPermission() {
    return ipcRenderer.invoke("jishi:notification-permission");
  },
  notificationPermissionState() {
    return ipcRenderer.invoke("jishi:notification-permission");
  },
  clearReminders() { ipcRenderer.send('jishi:clear-reminders'); },
  syncReminders(payload) {
    ipcRenderer.send("jishi:sync-reminders", String(payload));
  },
  downloadUpdate(payload) {
    return ipcRenderer.invoke("jishi:update-download-start", String(payload));
  },
  updateDownloadState() {
    return ipcRenderer.invoke("jishi:update-download-state");
  },
  onUpdateDownload(listener) {
    if (typeof listener !== "function") return () => {};
    const receive = (_event, state) => listener(state);
    ipcRenderer.on("jishi:update-download", receive);
    return () => ipcRenderer.removeListener("jishi:update-download", receive);
  },
});
ipcRenderer.on('jishi:reminder-error', () => window.dispatchEvent(new Event('jishi-native-reminders-unavailable')));
