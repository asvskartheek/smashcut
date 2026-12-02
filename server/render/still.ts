import sharp from 'sharp';

/**
 * A gallery still from a captured frame: transparent areas on the studio's dark tile colour, shrunk to `width`.
 * Done with sharp in-process (it used to open a browser page just to place one picture on a background).
 */
export function stillPng(frame: Buffer, width: number, bg = '#16161b'): Promise<Buffer> {
  return sharp(frame).flatten({ background: bg }).resize({ width, withoutEnlargement: true }).png({ compressionLevel: 6 }).toBuffer();
}
