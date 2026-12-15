// R-CLS-05.2: one download with every file of an investment. A plain zip with the files stored as they are (the PDFs and
// images inside are compressed already), so no library is needed. Names are ASCII and the whole stays far under 4 GB.
import { crc32 } from 'node:zlib'

export interface ZipEntry {
  name: string
  data: Buffer
}

// 1 January 2000, 00:00: every entry carries the same date, so the same files make the same archive
const DOS_TIME = 0
const DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1

export function zip(entries: readonly ZipEntry[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(e.name)) throw new Error('zip entry names are plain ASCII')
    const name = Buffer.from(e.name, 'ascii')
    const crc = crc32(e.data) >>> 0
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4) // version needed
    local.writeUInt16LE(0, 6) // flags
    local.writeUInt16LE(0, 8) // stored
    local.writeUInt16LE(DOS_TIME, 10)
    local.writeUInt16LE(DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(e.data.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)
    const head = Buffer.alloc(46)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(20, 4) // made by
    head.writeUInt16LE(20, 6) // version needed
    head.writeUInt16LE(0, 8)
    head.writeUInt16LE(0, 10)
    head.writeUInt16LE(DOS_TIME, 12)
    head.writeUInt16LE(DOS_DATE, 14)
    head.writeUInt32LE(crc, 16)
    head.writeUInt32LE(e.data.length, 20)
    head.writeUInt32LE(e.data.length, 24)
    head.writeUInt16LE(name.length, 28)
    head.writeUInt32LE(offset, 42)
    parts.push(local, name, e.data)
    central.push(head, name)
    offset += local.length + name.length + e.data.length
  }
  const dir = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(dir.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, dir, end])
}
