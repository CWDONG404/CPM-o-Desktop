/**
 * 最小 zip 写入器（STORE 无压缩；导出 /sessions/:id/export 的打包层）。
 *
 * 选型说明：不引 archiver/adm-zip 等新依赖——导出内容以 WAV（本就不可压）与
 * manifest.json 为主，STORE 条目 + 自带 CRC32 表是最稳的最小实现（zip 规范
 * APPNOTE 4.4.x：local file header + central directory + EOCD，全部定长小结构）。
 * 限制（导出场景内足够）：单文件 < 4GB、条目数 < 65535（zip32）；文件名 ASCII/UTF-8
 * （通用位 flag bit11 置位声明 UTF-8）。
 *
 * readStoredZipEntries：配套解析器（测试解包断言 manifest / 审计用），只认本写入器
 * 产出的 STORE 条目形状。
 */

export interface ZipEntry {
  /** zip 内相对路径（正斜杠分隔，如 recordings/<uttId>.wav）。 */
  name: string;
  data: Buffer;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
/** version made by / needed：2.0（STORE 无压缩的最低要求）。 */
const ZIP_VERSION = 20;
/** 通用位 flag bit11：文件名/注释按 UTF-8 解释。 */
const FLAG_UTF8 = 0x0800;
/** 压缩方法 0 = STORE。 */
const METHOD_STORE = 0;

/** CRC-32（IEEE 802.3 多项式 0xEDB88320，查表法）——标准校验值 crc32("123456789")=0xCBF43926。 */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(data: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 当前时刻的 DOS 时间/日期（zip 头两字段；秒精度 2s，导出场景无所谓）。 */
function dosDateTime(date: Date): { time: number; date: number } {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = (Math.max(0, date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, date: day };
}

/** 组一个 STORE zip（条目按传入顺序写入）。 */
export function buildStoredZip(entries: ZipEntry[], now: Date = new Date()): Buffer {
  const { time, date } = dosDateTime(now);
  const chunks: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(SIG_LOCAL, 0);
    local.writeUInt16LE(ZIP_VERSION, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(METHOD_STORE, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18); // csize（STORE：= size）
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len
    chunks.push(local, nameBuf, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(SIG_CENTRAL, 0);
    central.writeUInt16LE(ZIP_VERSION, 4); // version made by
    central.writeUInt16LE(ZIP_VERSION, 6); // version needed
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(METHOD_STORE, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    // extra/comment/disk/internal attr = 0；external attr = 0（无权限位诉求）
    central.writeUInt32LE(offset, 42); // local header 偏移
    centrals.push(central, nameBuf);

    offset += 30 + nameBuf.length + entry.data.length;
  }
  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8); // 本盘条目数
  eocd.writeUInt16LE(entries.length, 10); // 总条目数
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16); // central directory 起始偏移
  return Buffer.concat([...chunks, ...centrals, eocd]);
}

/** 解包 STORE zip（只认本写入器形状；CRC 不符/形状异常直接抛错——测试断言用）。 */
export function readStoredZipEntries(zip: Buffer): ZipEntry[] {
  const entries: ZipEntry[] = [];
  let offset = 0;
  while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === SIG_LOCAL) {
    const method = zip.readUInt16LE(offset + 8);
    if (method !== METHOD_STORE) throw new Error(`unexpected compression method: ${method}`);
    const crc = zip.readUInt32LE(offset + 14);
    const size = zip.readUInt32LE(offset + 22);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const data = Buffer.from(zip.subarray(dataStart, dataStart + size));
    if (crc32(data) !== crc) throw new Error(`crc mismatch for entry: ${name}`);
    entries.push({ name, data });
    offset = dataStart + size;
  }
  return entries;
}
