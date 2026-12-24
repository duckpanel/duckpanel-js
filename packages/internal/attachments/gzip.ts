export function gzip(data: Uint8Array): Uint8Array | Promise<Uint8Array> {
  if (typeof CompressionStream === 'undefined') return storedGzip(data);
  const stream = new CompressionStream('gzip');
  const body = new Response(new Uint8Array(data)).body!.pipeThrough(stream);
  return new Response(body).arrayBuffer().then(buffer => new Uint8Array(buffer));
}

/** Gzip with uncompressed DEFLATE blocks for runtimes without CompressionStream. */
export function storedGzip(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.length / 65535));
  const output = new Uint8Array(10 + blocks * 5 + data.length + 8);
  const view = new DataView(output.buffer);
  output.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  let offset = 10;
  for (let i = 0; i < blocks; i++) {
    const block = data.subarray(i * 65535, (i + 1) * 65535);
    output[offset] = i === blocks - 1 ? 1 : 0;
    view.setUint16(offset + 1, block.length, true);
    view.setUint16(offset + 3, ~block.length, true);
    output.set(block, offset + 5);
    offset += 5 + block.length;
  }

  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  view.setUint32(offset, ~crc, true);
  view.setUint32(offset + 4, data.length, true);
  return output;
}
