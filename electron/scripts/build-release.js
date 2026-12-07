'use strict';
// node scripts/build-release.js [--mac] [--desktop]
// Produces the upload-ready installer: dist/TMTCams-Setup-<version>.exe (or .dmg)
//
//   --desktop   (Windows, optional) also copy the installer to the Desktop and
//               refresh the Desktop/TMTCams/ dev copy. Off by default so a build
//               never touches anything outside dist/.
const { execSync } = require('child_process');
const fs   = require('fs');
const path = require('path');
const { syncUnpackedToDesktop, killAppProcesses, APP_NAME } = require('./_sync-desktop');

const ROOT     = path.join(__dirname, '..');
const DIST     = path.join(ROOT, 'dist');
const pkg      = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const isMac    = process.argv.includes('--mac') || process.platform === 'darwin';
const toDesktop = process.argv.includes('--desktop') && !process.env.CI;
const platform = isMac ? 'macOS DMG' : 'Windows NSIS installer';
const flag     = isMac ? '--mac'      : '--win';

console.log(`\n━━━  ${APP_NAME} — release build  (v${pkg.version} · ${platform})  ━━━\n`);

// Stop a copy of the app running out of dist/ (file locks). Only that — never
// other apps that happen to have "TMT" or "electron" in their name.
killAppProcesses([path.join(DIST, 'win-unpacked')]);

// The app icon is generated (assets/icon.ico + icon.png are gitignored). On a
// fresh clone / CI they are missing, so make them before building.
if (!fs.existsSync(path.join(ROOT, 'assets', isMac ? 'icon.png' : 'icon.ico'))) {
  try {
    console.log('App icon missing — generating it from assets/icon.svg…');
    execSync('node scripts/make-icon.js', { cwd: ROOT, stdio: 'inherit', timeout: 120000 });
  } catch {
    console.warn('⚠  Could not generate the app icon — the build will use the default Electron icon.');
  }
}

// Build
console.log(`Building ${platform}…\n`);
try {
  execSync(`npx electron-builder ${flag} --publish never`, {
    cwd:   ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      CSC_IDENTITY_AUTO_DISCOVERY: 'false',
      WIN_CSC_LINK: '',
    },
  });
} catch {
  console.error('\n✗  Build failed — see output above.');
  process.exit(1);
}

// Find the output file
const ext      = isMac ? 'dmg' : 'exe';
const outName  = `${APP_NAME}-Setup-${pkg.version}.${ext}`;
const outPath  = path.join(DIST, outName);

if (!fs.existsSync(outPath)) {
  console.error(`\n✗  Expected output not found: ${outPath}`);
  console.log('Files in dist/:');
  try { fs.readdirSync(DIST).forEach(f => console.log('  ', f)); } catch {}
  process.exit(1);
}

const sizeMb = (fs.statSync(outPath).size / 1024 / 1024).toFixed(0);

if (toDesktop && process.platform === 'win32') {
  const desktopDir = path.join(require('os').homedir(), 'Desktop');
  const destPath   = path.join(desktopDir, outName);
  try {
    // Remove older installers of this app left on the Desktop (old and new names)
    fs.readdirSync(desktopDir)
      .filter(f => /^TMT[- ]Streaming[- ]Setup.*\.exe$/i.test(f) || /^TMTCams-Setup-.*\.exe$/i.test(f))
      .forEach(f => { try { fs.rmSync(path.join(desktopDir, f)); } catch {} });
    fs.copyFileSync(outPath, destPath);
    console.log(`   Desktop:   ${destPath}  ✓`);
  } catch (e) {
    console.warn(`   Desktop copy failed: ${e.message}`);
  }
  syncUnpackedToDesktop(path.join(DIST, 'win-unpacked'));
}

console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
console.log(`✓  Output:    ${outPath}`);
console.log(`   Size:      ${sizeMb} MB`);
console.log(`   Version:   ${pkg.version}`);
console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
