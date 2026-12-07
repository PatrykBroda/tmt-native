// ── Input validation ─────────────────────────────────────────────────────────
// Bodies come from the desktop app but must never be trusted: a non-string
// field used to throw inside the handler (`name.trim is not a function`) and
// surface as a 500.
const str = (v, max) => (typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max) ? v.trim() : null;

export function validateDestination(body) {
  const b = body && typeof body === 'object' ? body : {};
  const name      = str(b.name, 60);
  const rtmpUrl   = str(b.rtmpUrl, 500);
  const streamKey = str(b.streamKey, 500);
  if (!name || !rtmpUrl || !streamKey) return { error: 'name, rtmpUrl, and streamKey are required' };
  if (!/^rtmps?:\/\/[^\s/]+(\/\S*)?$/i.test(rtmpUrl)) return { error: 'rtmpUrl must start with rtmp:// or rtmps://' };
  if (/\s/.test(streamKey)) return { error: 'streamKey must not contain spaces' };
  return { value: { name, rtmpUrl, streamKey } };
}
