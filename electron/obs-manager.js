'use strict';
const { app }  = require('electron');
const path     = require('path');
const fs       = require('fs');
const os       = require('os');
const { spawn, execSync } = require('child_process');
const crypto   = require('crypto');

// Per-platform OBS encoding specs.
// These are applied to basic.ini whenever a destination from that platform is primary.
const PLATFORM_PRESETS = {
  stripchat: {
    vBitrate:    4500,   // up to 6 Mbps allowed; 4500 gives headroom
    aBitrate:    128,    // Stripchat spec: 128 kbps
    outputCX:    1280,
    outputCY:    720,
    fpsNum:      30,
    // Stripchat: tune=zerolatency (x264), B-frames=0 (hardware), profile=main
    x264Opts:    'tune=zerolatency profile=main',
    bFrames:     0,
    profile:     'main',
    // NVENC: 'll' (low latency) disables lookahead — required for bf=0.
    // With hq/default tuning, NVENC lookahead forces a minimum of 2 B-frames
    // regardless of the NVENCBFrames=0 setting, causing Stripchat "BAD" audio.
    nvencTuning: 'll',
    nvencPreset: 'p5',
    nvencMultipass: 'disabled',
  },
  chaturbate: {
    vBitrate:    3500,
    aBitrate:    192,
    outputCX:    1280,
    outputCY:    720,
    fpsNum:      30,
    x264Opts:    '',
    bFrames:     2,
    profile:     'high',
    nvencTuning: 'hq',
    nvencPreset: 'p5',
    nvencMultipass: 'qres',
  },
};

const DEFAULT_PRESET = {
  vBitrate:  3500,
  aBitrate:  192,
  outputCX:  1280,
  outputCY:  720,
  fpsNum:    30,
  x264Opts:  '',
  bFrames:   2,
  profile:   'high',
  nvencTuning:    'hq',
  nvencPreset:    'p5',
  nvencMultipass: 'qres',
};

// The GPU does not change while the app runs — ask Windows once, not on every
// OBS (re)start (this is a blocking PowerShell call of up to 4 s).
let cachedEncoder = null;
function detectStreamEncoder() {
  if (cachedEncoder) return cachedEncoder;
  cachedEncoder = detectStreamEncoderUncached();
  return cachedEncoder;
}

function detectStreamEncoderUncached() {
  if (process.platform !== 'win32') return 'obs_x264';
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Get-WmiObject Win32_VideoController | Select-Object -ExpandProperty Name"',
      { encoding: 'utf8', timeout: 4000 }
    ).toLowerCase();
    // Prefer discrete GPUs — check NVIDIA first so hybrid laptops (NVIDIA+AMD) pick NVENC.
    if (out.includes('nvidia'))                        return 'obs_nvenc_h264_tex';
    if (out.includes('amd') || out.includes('radeon')) return 'h264_texture_amf';
    if (out.includes('intel'))                         return 'obs_qsv11_v2';
  } catch {}
  return 'obs_x264'; // CPU fallback — consistent with switch cases below
}

// ── Paths ─────────────────────────────────────────────────────────────────────
function getObsDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'obs')
    : path.join(__dirname, 'obs');
}

function getObsBin(obsDir) {
  switch (process.platform) {
    case 'win32':  return path.join(obsDir, 'bin', '64bit', 'obs64.exe');
    case 'darwin': return path.join(obsDir, 'OBS.app', 'Contents', 'MacOS', 'obs');
    default:       return path.join(obsDir, 'bin', '64bit', 'obs');
  }
}

// Portable OBS stores config next to the executable root
function getObsConfigDir(obsDir) {
  return path.join(obsDir, 'config', 'obs-studio');
}

// ── WebSocket password (auto-generated, persisted in userData) ────────────────
function getOrCreateWsPassword() {
  const passFile = path.join(app.getPath('userData'), 'obs-ws.key');
  try {
    return fs.readFileSync(passFile, 'utf8').trim();
  } catch {
    const pass = crypto.randomBytes(20).toString('hex');
    fs.writeFileSync(passFile, pass, 'utf8');
    return pass;
  }
}

// ── Config writers ─────────────────────────────────────────────────────────────

function writeGlobalIni(configDir, wsPort, wsPassword) {
  // [BasicWindow] settings keep OBS from ever showing a visible window.
  // SysTrayWhenStarted=true + SysTrayMinimizeToTray=true = starts straight to tray.
  // OBS 32.x uses fully-qualified theme IDs and reads Theme from [Appearance], not [General].
  // DEFAULT_THEME in OBS 32 source is "com.obsproject.Yami.Original".
  const ini = `[General]
LicenseAccepted=true
FirstRun=false
EnableAutoUpdates=false
AutoConfigWizardWasRun=true
Pre-Configured=true

[Appearance]
Theme=com.obsproject.Yami.Original

[Basic]
Profile=TMT
ProfileDir=TMT
SceneCollection=TMT
SceneCollectionFile=TMT

[BasicWindow]
SystemTrayEnabled=true
SysTrayWhenStarted=true
SysTrayMinimizeToTray=true
OpenStatsOnStartup=false

[OBSWebServer]
ServerEnabled=true
ServerPort=${wsPort}
AuthRequired=true
ServerPassword=${wsPassword}
Alerts=false
`;
  fs.mkdirSync(configDir, { recursive: true });
  // OBS 31+ copies global.ini into user.ini on first start and from then on reads
  // user.ini. On the NEXT start it sees our freshly written global.ini (no
  // Pre31Migrated flag) next to the old user.ini and stops on a modal
  // "Unable to migrate global configuration" error box - hidden by the window
  // hider, so the app just sat on "Studio starting". Every setting in user.ini
  // is ours, so drop it and let OBS migrate cleanly on each launch.
  try { fs.rmSync(path.join(configDir, 'user.ini'), { force: true }); } catch {}
  fs.writeFileSync(path.join(configDir, 'global.ini'), ini);
}

function writeProfileIni(configDir, primaryPlatform) {
  const profileDir = path.join(configDir, 'basic', 'profiles', 'TMT');
  fs.mkdirSync(profileDir, { recursive: true });

  const preset  = PLATFORM_PRESETS[primaryPlatform?.toLowerCase()] || DEFAULT_PRESET;
  const encoder = detectStreamEncoder();

  console.log('[obs-manager] platform=%s encoder=%s bitrate=%s bframes=%s', primaryPlatform || 'default', encoder, preset.vBitrate, preset.bFrames);

  // Advanced output mode — the only mode where OBS honours b-frames, tuning,
  // and other encoder-specific settings (Simple mode silently ignores them).
  // Encoder settings live in streamEncoder.json (written separately below).
  const ini = `[General]
Name=TMT
AutoConfigWizardWasRun=true
FirstRun=false

[Video]
BaseCX=1920
BaseCY=1080
OutputCX=${preset.outputCX}
OutputCY=${preset.outputCY}
FPSType=0
FPSCommon=${preset.fpsNum}
FPSNum=${preset.fpsNum}
FPSDen=1
ScaleType=lanczos
ColorFormat=NV12
ColorSpace=sRGB
ColorRange=Partial

[Output]
Mode=Advanced

[AdvOut]
TrackIndex=1
Encoder=${encoder}
ABitrate=${preset.aBitrate}
RecFormat=mkv
RescaleOutput=false
AudioTrack1=true
AudioTrack2=false
AudioTrack3=false
AudioTrack4=false
AudioTrack5=false
AudioTrack6=false

[Audio]
SampleRate=48000
ChannelSetup=Stereo
DesktopAudioDevice1=default
DesktopAudioDevice2=disabled
AuxAudioDevice1=default
AuxAudioDevice2=disabled
AuxAudioDevice3=disabled
AuxAudioDevice4=disabled

[Stream]
BindIP=default
EnableMultitrackVideo=false
`;
  fs.writeFileSync(path.join(profileDir, 'basic.ini'), ini);
  writeStreamEncoderJson(profileDir, encoder, preset);
}

// Write streamEncoder.json — OBS Advanced mode reads this for all encoder settings.
// This is the only reliable way to control b-frames, tuning, and multipass.
function writeStreamEncoderJson(profileDir, encoder, preset) {
  let settings;
  switch (encoder) {
    case 'obs_nvenc_h264_tex':
      settings = {
        bitrate:      preset.vBitrate,
        rate_control: 'CBR',
        keyint_sec:   2,
        preset2:      preset.nvencPreset  || 'p5',
        tune:         preset.nvencTuning  || 'hq',
        bf:           preset.bFrames      ?? 2,
        profile:      preset.profile      || 'high',
        // lookahead forces bf>=2 in NVENC regardless of bf=0; disable when ll tuning.
        lookahead:    preset.nvencTuning === 'll' ? false : true,
        psycho_aq:    preset.nvencTuning === 'll' ? false : true,
        multipass:    preset.nvencMultipass || 'qres',
      };
      break;
    case 'h264_texture_amf':
      settings = {
        bitrate:      preset.vBitrate,
        rate_control: 'CBR',
        keyint_sec:   2,
        bf:           preset.bFrames ?? 2,
        profile:      preset.profile  || 'high',
      };
      break;
    case 'obs_qsv11_v2':
      settings = {
        target_bitrate: preset.vBitrate,
        rate_control:   'CBR',
        keyint_sec:     2,
        profile:        preset.profile || 'high',
      };
      break;
    case 'obs_x264':
    default:
      settings = {
        bitrate:      preset.vBitrate,
        rate_control: 'CBR',
        keyint_sec:   2,
        preset:       'veryfast',
        tune:         preset.x264Opts?.includes('zerolatency') ? 'zerolatency' : '',
        x264opts:     preset.x264Opts || '',
        profile:      preset.profile  || 'high',
      };
      break;
  }
  fs.writeFileSync(path.join(profileDir, 'streamEncoder.json'), JSON.stringify(settings, null, 2));
}

function writeSceneCollection(configDir) {
  const scenesDir = path.join(configDir, 'basic', 'scenes');
  fs.mkdirSync(scenesDir, { recursive: true });

  // Don't overwrite if the model already has sources set up (camera, screen capture, etc.).
  // We only write the blank starter collection on first install.
  const sceneFile = path.join(scenesDir, 'TMT.json');
  try {
    const existing = JSON.parse(fs.readFileSync(sceneFile, 'utf8'));
    const hasItems = existing.sources?.some(s => (s.settings?.items?.length ?? 0) > 0);
    if (hasItems) return;
  } catch {}

  const collection = {
    current_program_scene: 'Scene',
    current_scene: 'Scene',
    groups: [],
    modules: {},
    name: 'TMT',
    quick_transitions: [],
    saved_projectors: [],
    scaled_items: [],
    scene_order: [{ name: 'Scene' }],
    sources: [
      {
        deinterlace_field_order: 0,
        deinterlace_mode: 0,
        enabled: true,
        flags: 0,
        hotkeys: {},
        id: 'scene',
        mixers: 0,
        monitoring_type: 0,
        muted: false,
        name: 'Scene',
        prev_ver: null,
        private_settings: {},
        'push-to-mute-delay': 0,
        'push-to-mute': false,
        'push-to-talk-delay': 0,
        'push-to-talk': false,
        settings: { custom_size: false, id_counter: 0, items: [] },
        sync: 0,
        versioned_id: 'scene',
        volume: 1.0,
      },
    ],
    transition_duration: 300,
    transitions: [
      { id: 'fade_transition', name: 'Fade', settings: { duration: 300 } },
    ],
    version: 1,
  };

  fs.writeFileSync(sceneFile, JSON.stringify(collection, null, 2));
}

// Streaming architecture:
//  - First destination → OBS built-in RTMP output (service.json). StartStream starts it.
//  - Remaining destinations → obs-multi-rtmp, sync-start/stop so they follow the main output.
// This avoids double-streaming to the first platform and keeps one clean start/stop signal.
function writeMultiRtmpConfig(configDir, destinations) {
  const profileDir = path.join(configDir, 'basic', 'profiles', 'TMT');
  fs.mkdirSync(profileDir, { recursive: true });

  // service.json: first dest (real key) OR dummy localhost when no destinations.
  // This file must always exist to prevent OBS from showing the Auto-Config Wizard.
  const primary = destinations[0];
  fs.writeFileSync(
    path.join(profileDir, 'service.json'),
    JSON.stringify({
      settings: {
        bwtest: false,
        key:    primary ? primary.streamKey : 'configured',
        server: primary ? primary.rtmpUrl   : 'rtmp://127.0.0.1/live',
      },
      type: 'rtmp_custom',
    }, null, 2)
  );

  // obs-multi-rtmp: only destinations 2+ (first is already handled by service.json)
  const targets = destinations.slice(1).map(dest => ({
    id:              crypto.randomUUID(),
    name:            dest.name,
    protocol:        'RTMP',
    'service-param': { server: dest.rtmpUrl, key: dest.streamKey },
    'output-param':  {},
    'sync-start':    true,
    'sync-stop':     true,
  }));

  fs.writeFileSync(
    path.join(profileDir, 'obs-multi-rtmp.json'),
    JSON.stringify({ targets, video_configs: [], audio_configs: [] }, null, 2)
  );
}

function writeObsWebSocketConfig(configDir, wsPort, wsPassword) {
  // obs-websocket 5.x reads its config from plugin_config/obs-websocket/config.json,
  // NOT from global.ini [OBSWebServer]. Write the JSON config directly.
  const wsConfigDir = path.join(configDir, 'plugin_config', 'obs-websocket');
  fs.mkdirSync(wsConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(wsConfigDir, 'config.json'),
    JSON.stringify({
      alerts_enabled:  false,
      auth_required:   true,
      first_load:      false,
      server_enabled:  true,
      server_password: wsPassword,
      server_port:     wsPort,
    }, null, 2)
  );
}

// Clear crash-sentinel files so OBS never shows "Crash Detected" on startup.
// OBS 30+ creates a run_<uuid> file in .sentinel/ when it starts and removes it
// on clean exit. Force-killing OBS leaves these files, triggering the dialog.
// --disable-shutdown-check does not suppress this newer sentinel mechanism.
function clearObsSentinel(configDir) {
  const sentinelDir = path.join(configDir, '.sentinel');
  try {
    if (!fs.existsSync(sentinelDir)) return;
    for (const f of fs.readdirSync(sentinelDir)) {
      try { fs.unlinkSync(path.join(sentinelDir, f)); } catch {}
    }
    console.log('[obs-manager] sentinel cleared');
  } catch (err) {
    console.warn('[obs-manager] sentinel clear failed:', err.message);
  }
}

// ── Public: write everything OBS needs before launch ─────────────────────────
function initObsConfig({ destinations, wsPort, wsPassword }) {
  const obsDir          = getObsDir();
  const configDir       = getObsConfigDir(obsDir);
  const primaryPlatform = destinations[0]?.name || '';

  // Pre-create every directory OBS touches in portable mode so it never errors
  // on "Failed to create directory" for new installs.
  for (const sub of [
    '',
    'profiler_data',
    'logs',
    'crashes',
    'plugin_config',
    'plugin_config/obs-websocket',
    'basic',
    'basic/scenes',
    'basic/profiles',
    'basic/profiles/TMT',
  ]) {
    try { fs.mkdirSync(path.join(configDir, sub), { recursive: true }); } catch {}
  }

  clearObsSentinel(configDir);
  writeGlobalIni(configDir, wsPort, wsPassword);
  writeObsWebSocketConfig(configDir, wsPort, wsPassword);
  writeProfileIni(configDir, primaryPlatform);
  writeSceneCollection(configDir);
  writeMultiRtmpConfig(configDir, destinations);

  // Pre-start the window hider now (before OBS spawns) so PowerShell has time
  // to compile Add-Type while OBS is still booting. Uses process-name lookup
  // so no PID is needed yet.
  startObsWindowHider();

  console.log('[obs-manager] config written →', configDir);
}

// ── Process management ────────────────────────────────────────────────────────
let obsProcess    = null;
let obsHiderProc  = null;
let obsDialogProc = null;  // fast VBScript companion — zero compile time

// Known OBS dialog titles to kill immediately.
const OBS_DIALOG_TITLES = [
  'Auto-Configuration Wizard',
  'OBS Studio Crash Detected',
  'Failed to start streaming',
  'Starting the output failed',
  'Unable to initialize video',
  'Failed to start recording',
  'Encoding Overloaded!',
  'Output is reconnecting',
  'Restart',
];

// Starts two hidden processes:
//
//  1. VBScript dialog-killer (zero startup delay, no compilation).
//     Uses WScript.Shell AppActivate + SendKeys ESC so known OBS dialogs
//     are dismissed within 200ms, even before the C# hider is compiled.
//
//  2. PowerShell C# hider (full window suppressor).
//     Caches the compiled DLL in %TEMP% so Add-Type compile only happens
//     ONCE (first run ~500ms), subsequent runs load the DLL instantly.
//     Also calls FindWindowW by title for belt-and-suspenders coverage.
function startObsWindowHider() {
  // Windows-only: this hides OBS's window/dialogs via PowerShell + VBScript
  // (AppActivate). macOS/Linux have no equivalent here — OBS is launched
  // minimized instead, so skip the hider entirely off Windows.
  if (process.platform !== 'win32') return;

  // Kill any previous instances
  for (const p of [obsHiderProc, obsDialogProc]) {
    if (p) { try { p.kill(); } catch {} }
  }
  obsHiderProc  = null;
  obsDialogProc = null;

  // ── 1. Fast VBScript companion ─────────────────────────────────────────────
  const titlesVbs = OBS_DIALOG_TITLES.map(t => `"${t}"`).join(',');
  const vbsContent =
`Dim oShell : Set oShell = CreateObject("WScript.Shell")
Dim titles : titles = Array(${titlesVbs})
Dim oWmi : Set oWmi = GetObject("winmgmts:")
Dim ticks : ticks = 0
Do While True
  WScript.Sleep 200
  ticks = ticks + 1
  ' Stop when the app is gone (crash / force-close) instead of looping forever.
  If ticks Mod 25 = 0 Then
    If oWmi.ExecQuery("Select ProcessId From Win32_Process Where ProcessId = ${process.pid}").Count = 0 Then WScript.Quit
  End If
  Dim i
  For i = 0 To UBound(titles)
    If oShell.AppActivate(titles(i)) Then
      WScript.Sleep 30
      oShell.SendKeys("{ESC}")
    End If
  Next
Loop`;

  const vbsPath = path.join(os.tmpdir(), 'obs-dialog-killer.vbs');
  try {
    fs.writeFileSync(vbsPath, vbsContent, 'utf8');
    obsDialogProc = spawn('wscript', ['/nologo', vbsPath], {
      stdio: 'ignore', detached: true, windowsHide: true,
    });
    obsDialogProc.unref();
    obsDialogProc.on('exit', () => { obsDialogProc = null; });
    console.log('[obs-manager] VBScript dialog killer started');
  } catch (err) {
    console.warn('[obs-manager] VBScript dialog killer failed:', err.message);
  }

  // ── 2. PowerShell C# hider with DLL caching ────────────────────────────────
  const dllPath  = path.join(os.tmpdir(), 'TMTOBSHider.dll').replace(/\\/g, '\\\\');
  const titles   = OBS_DIALOG_TITLES.map(t => `'${t}'`).join(',');

  const scriptContent =
`$ErrorActionPreference='SilentlyContinue'
$dll='${dllPath}'
$src=@"
using System;using System.Runtime.InteropServices;
public class OBSHider{
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int n);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc e,IntPtr p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h,uint cmd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint msg,IntPtr wp,IntPtr lp);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string c,string t);
  public delegate bool EnumWindowsProc(IntPtr h,IntPtr p);
  public static void HideAll(int pid){
    EnumWindows(delegate(IntPtr h,IntPtr p){
      uint w=0;GetWindowThreadProcessId(h,out w);
      if((int)w==pid){
        ShowWindow(h,0);
        if(GetWindow(h,4u)!=IntPtr.Zero)
          PostMessage(h,0x0010u,IntPtr.Zero,IntPtr.Zero);
      }
      return true;
    },IntPtr.Zero);
  }
}
"@
if(Test-Path $dll){
  try{Add-Type -Path $dll -EA Stop}catch{
    Remove-Item $dll -Force -EA SilentlyContinue
    Add-Type -TypeDefinition $src -OutputAssembly $dll -Language CSharp -EA SilentlyContinue
    Add-Type -Path $dll -EA SilentlyContinue
  }
}else{
  Add-Type -TypeDefinition $src -OutputAssembly $dll -Language CSharp -EA SilentlyContinue
  Add-Type -Path $dll -EA SilentlyContinue
}
$knownTitles=@(${titles})
$tick=0
while($true){
  Start-Sleep -Milliseconds 150
  # Stop when the app is gone (crash / force-close) instead of looping forever.
  $tick++
  if($tick % 30 -eq 0 -and -not (Get-Process -Id ${process.pid} -EA SilentlyContinue)){exit}
  foreach($t in $knownTitles){
    $h=[OBSHider]::FindWindowW($null,$t)
    if($h -ne [IntPtr]::Zero){[OBSHider]::PostMessage($h,0x0010,[IntPtr]::Zero,[IntPtr]::Zero)}
  }
  $procs=Get-Process obs64 -EA SilentlyContinue
  if(-not $procs){continue}
  foreach($p in $procs){try{[OBSHider]::HideAll($p.Id)}catch{}}
}`;

  const scriptPath = path.join(os.tmpdir(), 'obs-hider.ps1');
  try {
    fs.writeFileSync(scriptPath, scriptContent, 'utf8');
    obsHiderProc = spawn('powershell', [
      '-NonInteractive', '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-WindowStyle', 'Hidden', '-File', scriptPath,
    ], { stdio: 'ignore', detached: true, windowsHide: true });
    obsHiderProc.unref();
    obsHiderProc.on('exit', () => { obsHiderProc = null; });
    console.log('[obs-manager] window hider started');
  } catch (err) {
    console.warn('[obs-manager] window hider failed to start:', err.message);
  }
}

function spawnObs() {
  if (obsProcess && !obsProcess.killed) return;

  const obsDir = getObsDir();
  const obsBin = getObsBin(obsDir);

  if (!fs.existsSync(obsBin)) {
    throw new Error(
      `OBS binary not found at:\n  ${obsBin}\n\n` +
      `Extract the OBS Studio portable build into:\n  ${obsDir}\n\n` +
      `Then drop obs-multi-rtmp.dll into ${path.join(obsDir, 'obs-plugins', '64bit')}`
    );
  }

  // Kill any stale obs64.exe from previous runs before spawning.
  // A leftover OBS process holds the websocket port and causes the new instance
  // to fail to bind — Electron then connects to the stale process which has
  // wrong config, causing streaming to fail.
  killStaleObs();

  // --minimize-to-tray is a Windows/Linux tray feature; macOS OBS has no tray.
  const args = ['--portable', '--disable-shutdown-check', '--disable-updater'];
  if (process.platform !== 'darwin') args.splice(1, 0, '--minimize-to-tray');

  console.log('[obs-manager] launching OBS…');

  obsProcess = spawn(obsBin, args, {
    cwd:      path.dirname(obsBin),
    stdio:   'ignore',
    detached: false,
  });

  obsProcess.on('error', err => console.error('[OBS spawn error]', err.message));
  const proc = obsProcess;
  obsIntentionalKill = false;
  obsProcess.on('exit', (code, sig) => {
    console.log(`[OBS] exited code=${code} sig=${sig}`);
    if (obsProcess === proc) obsProcess = null;
    if (!obsIntentionalKill && typeof obsExitHandler === 'function') {
      try { obsExitHandler(code, sig); } catch (e) { console.error('[OBS exit handler]', e.message); }
    }
  });
}

// Called when OBS dies on its own (crash / user closed it). Not called for our own killObs().
let obsExitHandler = null;
let obsIntentionalKill = false;
function onUnexpectedExit(fn) { obsExitHandler = fn; }

// Restart budget: allow `max` respawns per `windowMs` so a crash-loop doesn't spin forever.
function createRespawnLimiter(max = 5, windowMs = 10 * 60 * 1000) {
  let times = [];
  return function tryRespawn(now = Date.now()) {
    times = times.filter(t => now - t < windowMs);
    if (times.length >= max) return false;
    times.push(now);
    return true;
  };
}

// Force-kill any stray OBS process (holds the WS port / config lock), per-OS.
function killStaleObs() {
  try {
    const { execSync, execFileSync } = require('child_process');
    if (process.platform === 'win32') {
      // Only OUR bundled OBS. The old `taskkill /IM obs64.exe` also killed a
      // model's own OBS Studio (and anything it was recording) every time the
      // app started, logged out or closed.
      const bin = getObsBin(getObsDir()).replace(/'/g, "''");
      execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        "Get-Process obs64 -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq '" + bin + "' } | Stop-Process -Force -ErrorAction SilentlyContinue"],
        { stdio: 'ignore', timeout: 8000, windowsHide: true });
    } else {
      // macOS / Linux
      execSync("pkill -x obs 2>/dev/null; pkill -f 'OBS.app/Contents/MacOS/obs' 2>/dev/null; true",
        { stdio: 'ignore', timeout: 4000, shell: '/bin/sh' });
    }
  } catch { /* nothing running — fine */ }
}

function killObs() {
  obsIntentionalKill = true;
  for (const p of [obsHiderProc, obsDialogProc]) {
    if (p) { try { p.kill(); } catch {} }
  }
  obsHiderProc  = null;
  obsDialogProc = null;
  if (obsProcess) {
    try { obsProcess.kill(); } catch {}
    obsProcess = null;
  }
  killStaleObs();
}

function isObsRunning() {
  return !!obsProcess && !obsProcess.killed;
}

module.exports = {
  getObsDir,
  getObsBin,
  getObsConfigDir,
  getOrCreateWsPassword,
  initObsConfig,
  writeMultiRtmpConfig,
  spawnObs,
  killObs,
  isObsRunning,
  onUnexpectedExit,
  createRespawnLimiter,
};
