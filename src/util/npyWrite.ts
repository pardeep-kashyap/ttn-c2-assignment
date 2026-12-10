/** Write a 2-D float32 array in NumPy .npy format (C order). */

export function writeNpyFloat32(rows: Float32Array[]): Uint8Array {
  const height = rows.length;
  const width = rows[0]?.length ?? 0;
  const flat = new Float32Array(height * width);
  for (let r = 0; r < height; r++) {
    flat.set(rows[r]!, r * width);
  }
  const header = `{'descr': '<f4', 'fortran_order': False, 'shape': (${height}, ${width}), }`;
  const headerLen = header.length + 1;
  const padding = (16 - ((10 + headerLen) % 16)) % 16;
  const headerPadded = header + " ".repeat(padding) + "\n";
  const headerBytes = new TextEncoder().encode(headerPadded);

  const total = 10 + headerBytes.length + flat.byteLength;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  out.set([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 0x01, 0x00], 0);
  view.setUint16(8, headerBytes.length, true);
  out.set(headerBytes, 10);
  out.set(new Uint8Array(flat.buffer, flat.byteOffset, flat.byteLength), 10 + headerBytes.length);
  return out;
}