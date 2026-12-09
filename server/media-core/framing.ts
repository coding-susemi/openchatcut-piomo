export const MAX_FRAME = 64 << 20;
export type Header = Record<string, unknown>;
export interface Frame { header: Header; payload: Buffer }

function checkSizes(h: number, p: number) {
  if (!h || h > 256 << 10 || h + p + 8 > MAX_FRAME) throw Error('invalid media-core frame length');
}

export function encodeFrame(header: Header, payload: Buffer = Buffer.alloc(0)): Buffer {
  const json = Buffer.from(JSON.stringify(header));
  checkSizes(json.length, payload.length);
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32LE(json.length);
  prefix.writeUInt32LE(payload.length, 4);
  return Buffer.concat([prefix, json, payload]);
}

// Allocate once per frame after validating the prefix, even for byte-split input.
export class FrameDecoder {
  private prefix = Buffer.alloc(8);
  private body: Buffer | undefined;
  private offset = 0;
  private headerSize = 0;

  push(chunk: Buffer, accept: (frame: Frame) => void) {
    while (chunk.length) {
      const target = this.body ?? this.prefix;
      const n = chunk.copy(target, this.offset, 0, target.length - this.offset);
      this.offset += n;
      chunk = chunk.subarray(n);
      if (this.offset !== target.length) continue;
      this.offset = 0;
      if (!this.body) {
        this.headerSize = target.readUInt32LE();
        const p = target.readUInt32LE(4);
        checkSizes(this.headerSize, p);
        this.body = Buffer.allocUnsafe(this.headerSize + p);
      } else {
        this.body = undefined;
        const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(target.subarray(0, this.headerSize)));
        if (!header || typeof header !== 'object' || Array.isArray(header)) throw Error('invalid media-core header');
        accept({ header, payload: target.subarray(this.headerSize) });
      }
    }
  }

  get complete() { return !this.body && !this.offset; }
}
