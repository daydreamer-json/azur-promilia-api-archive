// Bootstrap JSON extractor for AzurPromiliaJP_Data/resources.assets.
// Anchor search + outermost-first brace matching + JSON.parse validation.
// Anything unexpected throws; a wrong value is never returned silently.
const ANCHOR = Buffer.from('"launchSecret":"', 'utf8');
const WINDOW = 65536;
const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;

export function extractEmbeddedJson(data: Uint8Array): unknown {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const first = buf.indexOf(ANCHOR);
  if (first < 0 || buf.indexOf(ANCHOR, first + 1) >= 0) {
    throw new Error('embedded JSON anchor is not unique/found');
  }
  const lo = Math.max(0, first - WINDOW);
  const hi = Math.min(buf.length, first + WINDOW);
  for (let s = lo; s <= first; s += 1) {
    if (buf[s] !== OPEN_BRACE) {
      continue;
    }
    let depth = 0;
    for (let e = s; e < hi; e += 1) {
      const c = buf[e];
      if (c === OPEN_BRACE) {
        depth += 1;
      } else if (c === CLOSE_BRACE) {
        depth -= 1;
        if (depth === 0) {
          if (e >= first) {
            try {
              return JSON.parse(buf.subarray(s, e + 1).toString('utf8')) as unknown;
            } catch {
              // Balanced span but not valid JSON: keep scanning outward candidates.
            }
          }
          break;
        }
      }
    }
  }
  throw new Error('no valid JSON found around anchor');
}
