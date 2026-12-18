const fs = require('node:fs');
const path = require('node:path');

function createDesktopSettings(app) {
  const file = path.join(app.getPath('userData'), 'desktop-settings.json');
  const login = { path: process.execPath, args: ['--background-reminders'] };
  const settings = { quitOnClose: false, systemNotifications: true, desktopPopup: true };
  let initialized = false;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of Object.keys(settings)) {
      if (typeof saved[key] === 'boolean') settings[key] = saved[key];
    }
    initialized = true;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Unable to read desktop preferences');
  }
  function read(previouslyEnabled) {
    if (!initialized && typeof previouslyEnabled === 'boolean') return set('allNotifications', previouslyEnabled);
    const status = app.getLoginItemSettings(login);
    return { ...settings, autoStart: status.openAtLogin && status.executableWillLaunchAtLogin };
  }
  function set(key, value) {
    if (typeof key !== 'string' || typeof value !== 'boolean') throw new Error('Invalid desktop setting');
    if (key === 'autoStart') {
      app.setLoginItemSettings({ ...login, openAtLogin: value, enabled: value });
      if (read().autoStart !== value) throw new Error('Windows startup setting was not applied');
    } else {
      if (key !== 'allNotifications' && !Object.hasOwn(settings, key)) throw new Error('Unknown desktop setting');
      const patch = key === 'allNotifications' ? { systemNotifications: value, desktopPopup: value } : { [key]: value };
      fs.writeFileSync(file + '.tmp', JSON.stringify({ ...settings, ...patch }));
      fs.renameSync(file + '.tmp', file);
      Object.assign(settings, patch);
      initialized = true;
    }
    return read();
  }
  return { settings, read, set };
}

module.exports = { createDesktopSettings };
