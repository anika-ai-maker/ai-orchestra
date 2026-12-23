'use strict';

const { app, BrowserWindow, shell, utilityProcess } = require('electron');
const path = require('node:path');

const PORT = 3177;
const HOST = '127.0.0.1';
let backend;
let mainWindow;

function startBackend() {
  const dataDir = path.join(app.getPath('userData'), 'data');
  backend = utilityProcess.fork(path.join(app.getAppPath(), 'server.js'), [], {
    cwd: app.getAppPath(),
    env: { ...process.env, PORT: String(PORT), HOST, NODE_ENV: 'production', AI_ORCHESTRA_DATA_DIR: dataDir },
    stdio: 'pipe'
  });
  backend.on('exit', (code) => {
    if (!app.isQuitting && code !== 0) console.error(`AI Orchestra backend exited with code ${code}`);
  });
}

async function waitForBackend() {
  const url = `http://${HOST}:${PORT}/`;
  for (let i = 0; i < 80; i++) {
    try {
      const response = await fetch(url);
      if (response.ok) return url;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('AI Orchestra could not start its local service. Please restart the app.');
}

async function createWindow() {
  startBackend();
  const startUrl = await waitForBackend();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 980,
    minHeight: 680,
    show: false,
    autoHideMenuBar: true,
    title: 'AI Orchestra',
    icon: path.join(app.getAppPath(), 'public', 'assets', 'favicon.png'),
    backgroundColor: '#f1eff8',
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(startUrl)) {
      event.preventDefault();
      if (/^https:\/\//i.test(url)) shell.openExternal(url);
    }
  });
  await mainWindow.loadURL(startUrl);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(createWindow).catch((error) => {
  console.error(error);
  app.quit();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (backend && !backend.killed) backend.kill();
});

app.on('window-all-closed', () => app.quit());
