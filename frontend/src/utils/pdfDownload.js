const PDF_MAGIC = '%PDF-';

export async function isPdfBlob(value) {
  if (!value) return false;
  if (typeof value === 'string') {
    return value.startsWith(PDF_MAGIC);
  }
  if (value instanceof ArrayBuffer) {
    const bytes = new Uint8Array(value, 0, Math.min(5, value.byteLength));
    return String.fromCharCode(...bytes) === PDF_MAGIC;
  }
  if (ArrayBuffer.isView(value)) {
    const bytes = new Uint8Array(value.buffer, value.byteOffset, Math.min(5, value.byteLength));
    return String.fromCharCode(...bytes) === PDF_MAGIC;
  }
  if (typeof value.slice === 'function') {
    const head = value.slice(0, 5);
    if (head && typeof head.text === 'function') {
      return (await head.text()) === PDF_MAGIC;
    }
    if (head && typeof head.arrayBuffer === 'function') {
      const buf = new Uint8Array(await head.arrayBuffer());
      return String.fromCharCode(...buf) === PDF_MAGIC;
    }
  }
  return false;
}
