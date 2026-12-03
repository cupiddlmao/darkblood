// Read a fetch Response body without ever holding more than the cap. A plain
// arrayBuffer() allocates the whole response first, so one userscript request
// to a huge file could take down the process that hosts every tab.
class ResponseTooLarge extends Error {
  constructor(bytes) {
    super('response too large (' + bytes + ' bytes)');
    this.name = 'ResponseTooLarge';
    this.bytes = bytes;
  }
}

async function readCapped(body, maxBytes) {
  if (!body) return Buffer.alloc(0);
  const reader = typeof body.getReader === 'function' ? body.getReader() : null;
  if (!reader) {
    const buf = Buffer.from(await body.arrayBuffer());
    if (buf.length > maxBytes) throw new ResponseTooLarge(buf.length);
    return buf;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      throw new ResponseTooLarge(total);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

module.exports = { readCapped, ResponseTooLarge };
