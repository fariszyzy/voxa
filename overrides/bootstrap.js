'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { ensureElevatedOrContinue } = require('./elevate');
const {
  parseGroqTranscriptionCmd,
  parseGroqChatCmd,
  executeGroqTranscription,
  executeGroqChat,
} = require('./bilingual');
const { buildRendererPatchScript } = require('./renderer-patch');

// 1. Ensure High Integrity Level on Windows BEFORE upstream main.js claims single-instance lock.
const elevState = ensureElevatedOrContinue();
if (elevState.relaunched) {
  return;
}

const { app, ipcMain } = require('electron');

const DATA_FILE = path.join(os.homedir(), '.voxa', 'voxa-data.json');
const DIAG_LOG_FILE = path.join(os.homedir(), '.voxa', 'bilingual-diag.log');

function readVoxaData() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      cfg: (parsed && parsed.cfg) || {},
      dict: Array.isArray(parsed && parsed.dict) ? parsed.dict : [],
    };
  } catch {
    return { cfg: {}, dict: [] };
  }
}

// 2. Wrap ipcMain.handle BEFORE requiring upstream main.js so main.js stays 100% unmodified.
const origHandle = ipcMain.handle.bind(ipcMain);
let procKillHandler = null;
const activeScripts = { hold: null, overlay: null };

ipcMain.handle = function patchedIpcHandle(channel, listener) {
  if (channel === 'proc.kill') {
    procKillHandler = listener;
    return origHandle(channel, listener);
  }

  if (channel === 'spawn') {
    return origHandle(channel, async (event, cmd, args) => {
      const argStr = Array.isArray(args) ? args.join(' ') : '';
      let scriptKind = null;
      if (/hold\.ps1\b/i.test(argStr)) scriptKind = 'hold';
      else if (/overlay\.ps1\b/i.test(argStr)) scriptKind = 'overlay';

      // Prevent orphaned duplicate hold.ps1 / overlay.ps1 PowerShell listeners.
      if (scriptKind && activeScripts[scriptKind] && procKillHandler) {
        try {
          await procKillHandler(event, activeScripts[scriptKind]);
        } catch {}
        activeScripts[scriptKind] = null;
      }

      const id = await listener(event, cmd, args);
      if (scriptKind) {
        activeScripts[scriptKind] = id;
      }
      return id;
    });
  }

  if (channel === 'exec') {
    return origHandle(channel, async (event, cmd, opts) => {
      const txParsed = parseGroqTranscriptionCmd(cmd);
      if (txParsed) {
        try {
          const { cfg, dict } = readVoxaData();
          return await executeGroqTranscription({
            parsed: txParsed,
            cfg,
            dict,
            diagLogPath: DIAG_LOG_FILE,
          });
        } catch (err) {
          return { stdout: '', stderr: String(err && err.message ? err.message : err), code: 1 };
        }
      }

      const chatParsed = parseGroqChatCmd(cmd);
      if (chatParsed) {
        try {
          const { cfg, dict } = readVoxaData();
          return await executeGroqChat({ parsed: chatParsed, cfg, dict });
        } catch (err) {
          return { stdout: '', stderr: String(err && err.message ? err.message : err), code: 1 };
        }
      }

      return listener(event, cmd, opts);
    });
  }

  return origHandle(channel, listener);
};

// 3. Inject renderer UI options (ar-en, ar) and elevation indicator without modifying index.html.
app.on('browser-window-created', (_event, win) => {
  const inject = () => {
    if (!win || win.isDestroyed()) return;
    const { cfg } = readVoxaData();
    const script = buildRendererPatchScript({
      elevated: elevState.elevated,
      savedLang: cfg.lang || '',
    });
    win.webContents.executeJavaScript(script, true).catch(() => {});
  };
  win.webContents.on('dom-ready', inject);
  win.webContents.on('did-finish-load', inject);
});

// 4. Boot upstream Voxa main.js untouched.
require('../main.js');
