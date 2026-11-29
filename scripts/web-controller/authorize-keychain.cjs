/**
 * One-shot GUI helper: opens Electron in the logged-in user's Aqua session and
 * calls safeStorage.encryptString/decryptString so macOS presents the Keychain
 * authorization dialog ("Always Allow") on screen.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, safeStorage } = require('electron');

const dataDir =
  process.env.CINDY_WEB_CONTROLLER_DATA_DIR ||
  path.join(os.homedir(), 'Library', 'Application Support', 'CindyWebController');
const statusFile = path.join(dataDir, 'keychain-auth-status.json');

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
app.setPath('userData', dataDir);
app.setName('Cindy');

app.whenReady().then(() => {
  try {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('safeStorage encryption unavailable');
    }
    const enc = safeStorage.encryptString('cindy-web-controller-keychain-ok');
    const dec = safeStorage.decryptString(enc);
    if (dec !== 'cindy-web-controller-keychain-ok') {
      throw new Error('roundtrip mismatch');
    }
    fs.writeFileSync(
      statusFile,
      JSON.stringify({ ok: true, at: Date.now() }) + '\n',
      { mode: 0o600 },
    );
    app.quit();
  } catch (error) {
    fs.writeFileSync(
      statusFile,
      JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), at: Date.now() }) + '\n',
      { mode: 0o600 },
    );
    app.exit(1);
  }
});
