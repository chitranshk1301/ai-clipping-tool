import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";

// Streams every clip of a job as a single .zip download.
// MP4s are already compressed, so entries are STORED (no deflate): fast, low CPU, and the exact
// Content-Length is known up front so the browser shows real download progress.
// ZIP64 records are added automatically when the archive passes 4 GB.

export const dynamic = "force-dynamic";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32Update(crc: number, buf: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d: Date) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const date = ((Math.max(d.getFullYear(), 1980) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

const MAX32 = 0xffffffff;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_UTF8 = 0x0800;

interface Entry {
  name: Buffer;
  filePath: string;
  size: number;
  mtime: Date;
  offset: number;
  crc: number;
}

function localHeader(e: Entry): Buffer {
  const { time, date } = dosDateTime(e.mtime);
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(20, 4); // version needed
  b.writeUInt16LE(FLAG_DATA_DESCRIPTOR | FLAG_UTF8, 6);
  b.writeUInt16LE(0, 8); // method: store
  b.writeUInt16LE(time, 10);
  b.writeUInt16LE(date, 12);
  // crc / sizes = 0 -> come in the data descriptor
  b.writeUInt16LE(e.name.length, 26);
  b.writeUInt16LE(0, 28);
  return Buffer.concat([b, e.name]);
}

function dataDescriptor(e: Entry): Buffer {
  const b = Buffer.alloc(16);
  b.writeUInt32LE(0x08074b50, 0);
  b.writeUInt32LE(e.crc, 4);
  b.writeUInt32LE(e.size, 8);
  b.writeUInt32LE(e.size, 12);
  return b;
}

function centralHeader(e: Entry): Buffer {
  const { time, date } = dosDateTime(e.mtime);
  const needs64 = e.offset >= MAX32;
  const extra = Buffer.alloc(needs64 ? 12 : 0);
  if (needs64) {
    extra.writeUInt16LE(0x0001, 0);
    extra.writeUInt16LE(8, 2);
    extra.writeBigUInt64LE(BigInt(e.offset), 4);
  }
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(needs64 ? 45 : 20, 4); // version made by
  b.writeUInt16LE(needs64 ? 45 : 20, 6); // version needed
  b.writeUInt16LE(FLAG_DATA_DESCRIPTOR | FLAG_UTF8, 8);
  b.writeUInt16LE(0, 10);
  b.writeUInt16LE(time, 12);
  b.writeUInt16LE(date, 14);
  b.writeUInt32LE(e.crc, 16);
  b.writeUInt32LE(e.size, 20);
  b.writeUInt32LE(e.size, 24);
  b.writeUInt16LE(e.name.length, 28);
  b.writeUInt16LE(extra.length, 30);
  b.writeUInt32LE(needs64 ? MAX32 : e.offset, 42);
  return Buffer.concat([b, e.name, extra]);
}

function endRecords(count: number, cdOffset: number, cdSize: number): Buffer {
  const parts: Buffer[] = [];
  const needs64 = cdOffset >= MAX32 || cdSize >= MAX32 || count >= 0xffff;
  if (needs64) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(count), 24);
    z.writeBigUInt64LE(BigInt(count), 32);
    z.writeBigUInt64LE(BigInt(cdSize), 40);
    z.writeBigUInt64LE(BigInt(cdOffset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(cdOffset + cdSize), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(z, loc);
  }
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0);
  e.writeUInt16LE(Math.min(count, 0xffff), 8);
  e.writeUInt16LE(Math.min(count, 0xffff), 10);
  e.writeUInt32LE(Math.min(cdSize, MAX32), 12);
  e.writeUInt32LE(Math.min(cdOffset, MAX32), 16);
  parts.push(e);
  return Buffer.concat(parts);
}

export async function GET(req: NextRequest) {
  const jobId = new URL(req.url).searchParams.get("jobId");
  if (!jobId) return new NextResponse("Missing jobId", { status: 400 });

  const safeJobId = path.basename(jobId);
  const jobDir = path.resolve(process.cwd(), "..", "backend", "output", safeJobId);
  if (!fs.existsSync(jobDir)) return new NextResponse("Job not found", { status: 404 });

  const files = fs
    .readdirSync(jobDir)
    .filter((f) => f.toLowerCase().endsWith(".mp4"))
    .sort();
  if (files.length === 0) return new NextResponse("No clips found", { status: 404 });

  // Lay out the archive and compute its exact size before streaming.
  const entries: Entry[] = [];
  let offset = 0;
  for (const f of files) {
    const filePath = path.join(jobDir, f);
    const stat = fs.statSync(filePath);
    if (stat.size >= MAX32) continue; // single clips are never this big; skip rather than corrupt
    const name = Buffer.from(f, "utf-8");
    entries.push({ name, filePath, size: stat.size, mtime: stat.mtime, offset, crc: 0 });
    offset += 30 + name.length + stat.size + 16;
  }
  const cdOffset = offset;
  const cdSize = entries.reduce((n, e) => n + 46 + e.name.length + (e.offset >= MAX32 ? 12 : 0), 0);
  const tailSize = endRecords(entries.length, cdOffset, cdSize).length;
  const totalSize = cdOffset + cdSize + tailSize;

  let index = 0;
  let current: fs.ReadStream | null = null;

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (index >= entries.length) {
        const cd = Buffer.concat(entries.map(centralHeader));
        controller.enqueue(new Uint8Array(cd));
        controller.enqueue(new Uint8Array(endRecords(entries.length, cdOffset, cdSize)));
        controller.close();
        return;
      }
      const e = entries[index++];
      controller.enqueue(new Uint8Array(localHeader(e)));
      await new Promise<void>((resolve, reject) => {
        let crc = 0;
        current = fs.createReadStream(e.filePath, { highWaterMark: 1024 * 1024 });
        current.on("data", (chunk) => {
          const u8 = chunk as Buffer;
          crc = crc32Update(crc, u8);
          controller.enqueue(new Uint8Array(u8.buffer, u8.byteOffset, u8.byteLength));
        });
        current.on("end", () => {
          e.crc = crc;
          current = null;
          resolve();
        });
        current.on("error", reject);
      });
      controller.enqueue(new Uint8Array(dataDescriptor(e)));
    },
    cancel() {
      current?.destroy();
    },
  });

  const headers = new Headers();
  headers.set("Content-Type", "application/zip");
  headers.set("Content-Length", totalSize.toString());
  headers.set("Content-Disposition", `attachment; filename="clip-it-all_${safeJobId}.zip"`);
  headers.set("Cache-Control", "no-store");
  return new NextResponse(stream, { status: 200, headers });
}
