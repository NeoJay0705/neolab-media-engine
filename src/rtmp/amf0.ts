// AMF0 encode/decode (Adobe AMF0 specification). AMF3 (marker 0x11) is not supported.

export class Amf0Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Amf0Error";
  }
}

/** Marks the object-end marker (0x09) as a value. Valid only as an object terminator when decoding. */
export const AMF0_OBJECT_END: unique symbol = Symbol("amf0.objectEnd");

export class Amf0EcmaArray {
  readonly entries: Amf0Object;
  constructor(entries: Amf0Object) {
    this.entries = entries;
  }
}

export class Amf0Date {
  readonly ms: number;
  readonly timezone: number;
  constructor(ms: number, timezone = 0) {
    this.ms = ms;
    this.timezone = timezone;
  }
}

export interface Amf0Object {
  [key: string]: Amf0Value;
}

export type Amf0Value =
  | number
  | boolean
  | string
  | null
  | undefined
  | Amf0Value[]
  | Amf0Object
  | Amf0EcmaArray
  | Amf0Date
  | typeof AMF0_OBJECT_END;

const M_NUMBER = 0x00;
const M_BOOLEAN = 0x01;
const M_STRING = 0x02;
const M_OBJECT = 0x03;
const M_NULL = 0x05;
const M_UNDEFINED = 0x06;
const M_ECMA_ARRAY = 0x08;
const M_OBJECT_END = 0x09;
const M_STRICT_ARRAY = 0x0a;
const M_DATE = 0x0b;
const M_LONG_STRING = 0x0c;

const MAX_DEPTH = 32;

// ---------------------------------------------------------------- decode

class Reader {
  pos: number;
  constructor(readonly buf: Buffer, pos: number) {
    this.pos = pos;
  }
  need(n: number): void {
    if (this.buf.length - this.pos < n) throw new Amf0Error("truncated AMF0 data");
  }
  u8(): number {
    this.need(1);
    return this.buf[this.pos++]!;
  }
  u16(): number {
    this.need(2);
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  s16(): number {
    this.need(2);
    const v = this.buf.readInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  u32(): number {
    this.need(4);
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  f64(): number {
    this.need(8);
    const v = this.buf.readDoubleBE(this.pos);
    this.pos += 8;
    return v;
  }
  utf8(n: number): string {
    this.need(n);
    const s = this.buf.toString("utf8", this.pos, this.pos + n);
    this.pos += n;
    return s;
  }
}

/** Reads a value nested in a container; a bare object-end marker is not a valid element. */
function readNested(r: Reader, depth: number): Amf0Value {
  const v = readValue(r, depth);
  if (v === AMF0_OBJECT_END) throw new Amf0Error("unexpected AMF0 object end marker inside a container");
  return v;
}

function readProperties(r: Reader, depth: number): Amf0Object {
  const obj: Amf0Object = Object.create(null) as Amf0Object;
  for (;;) {
    const key = r.utf8(r.u16());
    if (key === "") {
      // An empty key must be followed by the object-end marker.
      if (r.u8() !== M_OBJECT_END) throw new Amf0Error("missing AMF0 object end marker");
      return obj;
    }
    obj[key] = readNested(r, depth + 1);
  }
}

function readValue(r: Reader, depth: number): Amf0Value {
  if (depth > MAX_DEPTH) throw new Amf0Error("AMF0 nesting too deep");
  const marker = r.u8();
  switch (marker) {
    case M_NUMBER:
      return r.f64();
    case M_BOOLEAN:
      return r.u8() !== 0;
    case M_STRING:
      return r.utf8(r.u16());
    case M_OBJECT:
      return readProperties(r, depth);
    case M_NULL:
      return null;
    case M_UNDEFINED:
      return undefined;
    case M_ECMA_ARRAY: {
      r.u32(); // approximate count; the terminator is authoritative
      return new Amf0EcmaArray(readProperties(r, depth));
    }
    case M_OBJECT_END:
      return AMF0_OBJECT_END;
    case M_STRICT_ARRAY: {
      const count = r.u32();
      if (count > r.buf.length - r.pos) throw new Amf0Error("AMF0 strict array count exceeds data");
      const arr: Amf0Value[] = [];
      for (let i = 0; i < count; i++) arr.push(readNested(r, depth + 1));
      return arr;
    }
    case M_DATE: {
      const ms = r.f64();
      return new Amf0Date(ms, r.s16());
    }
    case M_LONG_STRING:
      return r.utf8(r.u32());
    default:
      throw new Amf0Error(`unsupported AMF0 marker 0x${marker.toString(16)}`);
  }
}

/** Decodes one value starting at `offset`. A bare object-end marker is returned as AMF0_OBJECT_END. */
export function decodeOne(buf: Buffer, offset = 0): { value: Amf0Value; next: number } {
  const r = new Reader(buf, offset);
  const value = readValue(r, 0);
  return { value, next: r.pos };
}

/** Decodes consecutive values until the end of the buffer. A stray object-end marker is an error. */
export function decodeAll(buf: Buffer): Amf0Value[] {
  const out: Amf0Value[] = [];
  const r = new Reader(buf, 0);
  while (r.pos < buf.length) {
    const v = readValue(r, 0);
    if (v === AMF0_OBJECT_END) throw new Amf0Error("unexpected AMF0 object end marker");
    out.push(v);
  }
  return out;
}

// ---------------------------------------------------------------- encode

function writeKey(out: Buffer[], key: string): void {
  const b = Buffer.from(key, "utf8");
  if (b.length > 0xffff) throw new Amf0Error("AMF0 property name too long");
  const h = Buffer.alloc(2);
  h.writeUInt16BE(b.length);
  out.push(h, b);
}

function writeProperties(out: Buffer[], obj: Amf0Object, depth: number): void {
  for (const key of Object.keys(obj)) {
    writeKey(out, key);
    writeValue(out, obj[key], depth + 1);
  }
  out.push(Buffer.from([0, 0, M_OBJECT_END]));
}

function writeValue(out: Buffer[], v: Amf0Value, depth: number): void {
  if (depth > MAX_DEPTH) throw new Amf0Error("AMF0 nesting too deep");
  if (typeof v === "number") {
    const b = Buffer.alloc(9);
    b[0] = M_NUMBER;
    b.writeDoubleBE(v, 1);
    out.push(b);
  } else if (typeof v === "boolean") {
    out.push(Buffer.from([M_BOOLEAN, v ? 1 : 0]));
  } else if (typeof v === "string") {
    const s = Buffer.from(v, "utf8");
    if (s.length <= 0xffff) {
      const h = Buffer.alloc(3);
      h[0] = M_STRING;
      h.writeUInt16BE(s.length, 1);
      out.push(h, s);
    } else {
      const h = Buffer.alloc(5);
      h[0] = M_LONG_STRING;
      h.writeUInt32BE(s.length, 1);
      out.push(h, s);
    }
  } else if (v === null) {
    out.push(Buffer.from([M_NULL]));
  } else if (v === undefined) {
    out.push(Buffer.from([M_UNDEFINED]));
  } else if (v === AMF0_OBJECT_END) {
    out.push(Buffer.from([M_OBJECT_END]));
  } else if (Array.isArray(v)) {
    const h = Buffer.alloc(5);
    h[0] = M_STRICT_ARRAY;
    h.writeUInt32BE(v.length, 1);
    out.push(h);
    for (const e of v) writeValue(out, e, depth + 1);
  } else if (v instanceof Amf0EcmaArray) {
    const h = Buffer.alloc(5);
    h[0] = M_ECMA_ARRAY;
    h.writeUInt32BE(Object.keys(v.entries).length, 1);
    out.push(h);
    writeProperties(out, v.entries, depth);
  } else if (v instanceof Amf0Date) {
    const b = Buffer.alloc(11);
    b[0] = M_DATE;
    b.writeDoubleBE(v.ms, 1);
    b.writeInt16BE(v.timezone, 9);
    out.push(b);
  } else {
    out.push(Buffer.from([M_OBJECT]));
    writeProperties(out, v, depth);
  }
}

export function encode(...values: Amf0Value[]): Buffer {
  const out: Buffer[] = [];
  for (const v of values) writeValue(out, v, 0);
  return Buffer.concat(out);
}
