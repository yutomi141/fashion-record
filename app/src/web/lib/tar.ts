// tar（ustar）の組み立てと読み取り。書き出しのファイルに使う。依存ライブラリは使わない。
// 中身は Blob のまま扱い、全体を 1 つの配列にまとめない（画像が数百枚でも、読み取りはヘッダーの 512 バイトずつ）

const BLOCK = 512;
// ヘッダーの中の位置と長さ（POSIX ustar）
const NAME = { at: 0, len: 100 };
const MODE = { at: 100, len: 8 };
const UID = { at: 108, len: 8 };
const GID = { at: 116, len: 8 };
const SIZE = { at: 124, len: 12 };
const MTIME = { at: 136, len: 12 };
const CHECKSUM = { at: 148, len: 8 };
const TYPEFLAG = 156;
const MAGIC = { at: 257, len: 6 };
const VERSION = { at: 263, len: 2 };
const PREFIX = { at: 345, len: 155 };
const FILE_MODE = 0o644;
// size 欄（12 バイト、8 進 11 桁）で表せる上限
const MAX_SIZE = 8 ** 11 - 1;
const SPACE = 0x20;

export class TarError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TarError";
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function writeText(header: Uint8Array, field: { at: number; len: number }, value: string): void {
  const bytes = encoder.encode(value);
  if (bytes.length > field.len) throw new TarError(`tar の欄に入りきらない: ${value}`);
  header.set(bytes, field.at);
}

// 8 進の数を、欄の長さ - 1 桁で 0 埋めし、最後を NUL にする
const octal = (value: number, field: { len: number }) => `${value.toString(8).padStart(field.len - 1, "0")}\0`;

// 1 つのファイルのヘッダー（512 バイト）を作る。名前は ASCII で 100 バイトまで
export function tarHeader(name: string, size: number, mtimeSeconds: number): Uint8Array<ArrayBuffer> {
  if (!/^[\x21-\x7e]+$/.test(name) || name.length > NAME.len) throw new TarError(`tar に入れられない名前: ${name}`);
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_SIZE) throw new TarError(`tar に入れられない大きさ: ${size}`);
  const header = new Uint8Array(BLOCK);
  writeText(header, NAME, name);
  writeText(header, MODE, octal(FILE_MODE, MODE));
  writeText(header, UID, octal(0, UID));
  writeText(header, GID, octal(0, GID));
  writeText(header, SIZE, octal(size, SIZE));
  writeText(header, MTIME, octal(Math.max(0, Math.floor(mtimeSeconds)), MTIME));
  header[TYPEFLAG] = "0".charCodeAt(0);
  writeText(header, MAGIC, "ustar\0");
  writeText(header, VERSION, "00");
  // チェックサムは、チェックサムの欄を空白とみなして全バイトを足したもの
  header.fill(SPACE, CHECKSUM.at, CHECKSUM.at + CHECKSUM.len);
  const sum = header.reduce((total, byte) => total + byte, 0);
  writeText(header, CHECKSUM, `${sum.toString(8).padStart(6, "0")}\0 `);
  return header;
}

const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

// ファイルを順に足して、最後に 1 つの Blob にする。足したデータは Blob の部品として持つだけで、複製しない
export class TarWriter {
  // 画面とテスト（Workers の型）の両方で通るよう、BlobPart ではなく具体的な型で持つ
  private readonly parts: (Blob | Uint8Array<ArrayBuffer>)[] = [];
  private readonly names = new Set<string>();
  private bytes = 0;

  constructor(private readonly mtimeSeconds: number = Date.now() / 1000) {}

  add(name: string, data: Blob | Uint8Array<ArrayBuffer>): void {
    if (this.names.has(name)) throw new TarError(`同じ名前のファイルが 2 つある: ${name}`);
    const size = data instanceof Blob ? data.size : data.byteLength;
    this.parts.push(tarHeader(name, size, this.mtimeSeconds), data);
    const pad = padding(size);
    if (pad > 0) this.parts.push(new Uint8Array(pad));
    this.names.add(name);
    this.bytes += BLOCK + size + pad;
  }

  // ここまでの大きさ（終わりの印を除く）
  get size(): number {
    return this.bytes;
  }

  // 終わりの印（0 の 512 バイトを 2 つ）を付けて閉じる
  finish(type = "application/x-tar"): Blob {
    return new Blob([...this.parts, new Uint8Array(BLOCK * 2)], { type });
  }
}

export type TarEntry = { name: string; size: number; data: Blob };

function readText(header: Uint8Array, field: { at: number; len: number }): string {
  const bytes = header.subarray(field.at, field.at + field.len);
  const end = bytes.indexOf(0);
  return decoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
}

function readOctal(header: Uint8Array, field: { at: number; len: number }): number {
  if ((header[field.at] ?? 0) & 0x80) throw new TarError("ファイルが壊れている（大きさの欄が読めない）");
  const text = readText(header, field).trim();
  if (!/^[0-7]+$/.test(text)) throw new TarError("ファイルが壊れている（数の欄が読めない）");
  return Number.parseInt(text, 8);
}

const isZeroBlock = (block: Uint8Array) => block.every((byte) => byte === 0);

function verifyChecksum(header: Uint8Array): void {
  const expected = readOctal(header, CHECKSUM);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= CHECKSUM.at && i < CHECKSUM.at + CHECKSUM.len ? SPACE : (header[i] ?? 0);
  if (sum !== expected) throw new TarError("ファイルが壊れている（ヘッダーの検査の値が合わない）");
}

async function readBlock(file: Blob, offset: number): Promise<Uint8Array> {
  if (offset + BLOCK > file.size) throw new TarError("ファイルが途中で切れている");
  return new Uint8Array(await file.slice(offset, offset + BLOCK).arrayBuffer());
}

// tar を読み、ファイルの一覧を返す。中身は元の Blob の切り出し（読み込みはしない）。
// 壊れている・途中で切れている・対応していない種類を含むときは TarError
export async function readTar(file: Blob): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  const names = new Set<string>();
  let offset = 0;
  for (;;) {
    const header = await readBlock(file, offset);
    if (isZeroBlock(header)) {
      // 終わりの印は 0 のブロックが 2 つ
      const next = await readBlock(file, offset + BLOCK);
      if (!isZeroBlock(next)) throw new TarError("ファイルが壊れている（終わりの印の後に続きがある）");
      return entries;
    }
    verifyChecksum(header);
    if (!readText(header, MAGIC).startsWith("ustar")) throw new TarError("tar のファイルではない");
    const size = readOctal(header, SIZE);
    const prefix = readText(header, PREFIX);
    const base = readText(header, NAME);
    const name = prefix ? `${prefix}/${base}` : base;
    const type = String.fromCharCode(header[TYPEFLAG] ?? 0);
    const start = offset + BLOCK;
    const end = start + size;
    if (end > file.size) throw new TarError("ファイルが途中で切れている");
    if (type === "0" || type === "\0") {
      if (names.has(name)) throw new TarError(`同じ名前のファイルが 2 つある: ${name}`);
      names.add(name);
      entries.push({ name, size, data: file.slice(start, end) });
    } else if (type !== "5") {
      // ディレクトリ（5）は読み飛ばす。それ以外（リンク・拡張ヘッダーなど）は、このアプリが作らないので受け付けない
      throw new TarError("ふくログが作った形ではない tar のため読めない");
    }
    offset = end + padding(size);
  }
}
