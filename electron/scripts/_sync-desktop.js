'use strict';
// Shared helpers for the local build scripts.
//
//  - killAppProcesses(dirs): stop ONLY this app's processes that run out of the
//    given folders (never "everything with TMT or electron in its name" — that
//    used to take down unrelated apps and dev tools on the build machine).
//  - syncUnpackedToDesktop(dir): OPT-IN (`--desktop`) convenience for a dev box:
//    mirror a fresh win-unpacked/ into Desktop/TMTCams/, refresh the shortcut and
//    make sure the OBS firewall rule exists.
const { execFileSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

const APP_NAME    = 'TMTCams';
const LEGACY_NAME = 'TMT Native';

function ps(script, opts = {}) {
  return execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
    { stdio: 'pipe', timeout: 30000, ...opts }).toString();
}

// Stop processes whose executable lives under one of `dirs` (app + its bundled OBS).
function killAppProcesses(dirs) {
  if (process.platform !== 'win32') return;
  const list = dirs.filter(Boolean).map(d => path.resolve(d));
  if (!list.length) return;
  const arr = list.map(d => `'${d.replace(/'/g, "''")}\\'`).join(',');
  try {
    ps(`$dirs=@(${arr}); Get-Process | Where-Object { $p=$_.Path; $p -and ($dirs | Where-Object { $p.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }) } | Stop-Process -Force -ErrorAction SilentlyContinue`);
  } catch {}
}

function syncUnpackedToDesktop(unpackedDir) {
  if (process.platform !== 'win32') return;
  if (!fs.existsSync(unpackedDir)) {
    console.warn(`   Desktop folder sync skipped — not found: ${unpackedDir}`);
    return;
  }

  const DESKTOP    = path.join(os.homedir(), 'Desktop');
  const APP_FOLDER = path.join(DESKTOP, APP_NAME);
  const APP_EXE    = path.join(APP_FOLDER, `${APP_NAME}.exe`);
  const SHORTCUT   = path.join(DESKTOP, `${APP_NAME}.lnk`);
  const LEGACY_FOLDER = path.join(DESKTOP, LEGACY_NAME);

  // Stop only the copy that runs from the Desktop folder (old or new name).
  killAppProcesses([APP_FOLDER, LEGACY_FOLDER]);
  try { ps('Start-Sleep -Milliseconds 800'); } catch {}

  // Mirror unpacked → running app folder. robocopy exit code ≤7 = success.
  console.log(`   Syncing running app → ${APP_FOLDER} …`);
  try {
    execFileSync('robocopy', [unpackedDir, APP_FOLDER, '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/nc', '/ns', '/np'],
      { stdio: 'ignore' });
  } catch (e) {
    if (e.status > 7) { console.error('   robocopy failed:', e.message); return; }
  }

  // Refresh the Desktop shortcut.
  try {
    const q = s => s.replace(/'/g, "''");
    ps(`$ws=New-Object -ComObject WScript.Shell; $sc=$ws.CreateShortcut('${q(SHORTCUT)}'); $sc.TargetPath='${q(APP_EXE)}'; $sc.WorkingDirectory='${q(APP_FOLDER)}'; $sc.WindowStyle=1; $sc.Save()`);
  } catch {}

  // The app used to be called "TMT Native" — remove the old dev copy so there
  // are not two icons on the Desktop.
  for (const old of [LEGACY_FOLDER, path.join(DESKTOP, `${LEGACY_NAME}.lnk`), path.join(DESKTOP, `${LEGACY_NAME}.exe`)]) {
    try { fs.rmSync(old, { recursive: true, force: true }); } catch {}
  }

  // Ensure the OBS firewall rule points at the deployed obs64.exe (best-effort).
  // `netsh … show rule` exits 1 when the rule is missing, so that is not an error.
  try {
    const obsExe   = path.join(APP_FOLDER, 'resources', 'obs', 'bin', '64bit', 'obs64.exe');
    const ruleName = `${APP_NAME} - Streaming Engine`;
    let exists = false;
    try {
      exists = execFileSync('netsh', ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`],
        { stdio: 'pipe', timeout: 5000 }).toString().toLowerCase().includes('rule name');
    } catch {}
    if (!exists) {
      execFileSync('netsh', ['advfirewall', 'firewall', 'add', 'rule', `name=${ruleName}`, 'dir=in', 'action=allow',
        `program=${obsExe}`, 'enable=yes'], { stdio: 'ignore', timeout: 5000 });
    }
  } catch { /* needs admin — skip silently */ }

  console.log(`   Running app:  ${APP_FOLDER}  ✓`);
}

module.exports = { syncUnpackedToDesktop, killAppProcesses, APP_NAME, LEGACY_NAME };
