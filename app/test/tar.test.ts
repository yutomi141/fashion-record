import { describe, expect, it } from "vitest";
import { BACKUP_DATA_ENTRY, BACKUP_FORMAT, BACKUP_TABLES, BACKUP_VERSION, type BackupData, backupFileName } from "../src/shared/backup";
import { buildBackupTar, CancelledError, parseBackupFile } from "../src/web/lib/backupFile";
import { TarError, TarWriter, readTar, tarHeader } from "../src/web/lib/tar";

// 画面の側の、tar と書き出しのファイルの組み立て・読み取り（通信を含まない純粋な部分）

function bytes(n: number, seed = 1): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + seed) % 256;
  return out;
}
// TextEncoder の結果を、ArrayBuffer を持つ配列にする
const utf8 = (text: string): Uint8Array<ArrayBuffer> => new Uint8Array(new TextEncoder().encode(text));
const asBytes = async (blob: Blob): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await blob.arrayBuffer());
const KEY_A = "items/00000000-0000-4000-8000-000000000001";
const KEY_B = "worn/00000000-0000-4000-8000-000000000002";

function sampleData(): BackupData {
  const tables = Object.fromEntries(BACKUP_TABLES.map((t) => [t, []])) as unknown as BackupData["tables"];
  tables.items = [{ id: "a", name: "白シャツ", image_key: KEY_A }];
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: "2026-12-07T01:02:03.000Z",
    tables,
    images: [
      { key: KEY_A, contentType: "image/png", bytes: 700 },
      { key: KEY_B, contentType: "image/jpeg", bytes: 512 },
    ],
    missingImages: [],
  };
}
const fakeImages: Record<string, Uint8Array<ArrayBuffer>> = { [KEY_A]: bytes(700, 3), [KEY_B]: bytes(512, 9) };
const fetchFake = async (key: string) => new Blob([fakeImages[key] ?? new Uint8Array()]);

describe("tar", () => {
  it("組み立てて読み戻すと、名前と中身が元に戻る（0 バイト・512 の倍数・端数を含む）", async () => {
    const files: [string, Uint8Array<ArrayBuffer>][] = [
      ["data.json", utf8('{"a":"日本語"}')],
      ["empty", new Uint8Array()],
      ["images/items/x", bytes(512)],
      ["images/looks/y", bytes(1500, 7)],
    ];
    const writer = new TarWriter(1_700_000_000);
    for (const [name, data] of files) writer.add(name, name === "images/looks/y" ? new Blob([data]) : data);
    const tar = writer.finish();
    expect(tar.size % 512).toBe(0);
    expect(tar.size).toBe(writer.size + 1024);

    const entries = await readTar(tar);
    expect(entries.map((e) => [e.name, e.size])).toEqual(files.map(([name, data]) => [name, data.byteLength]));
    for (const [i, entry] of entries.entries()) expect(await asBytes(entry.data)).toEqual(files[i]?.[1]);
  });

  it("ヘッダーは ustar の形で、チェックサムが入る", () => {
    const header = tarHeader("data.json", 10, 0);
    const text = new TextDecoder().decode(header);
    expect(text.slice(0, 9)).toBe("data.json");
    expect(text.slice(124, 136)).toBe("00000000012\0");
    expect(text.slice(257, 263)).toBe("ustar\0");
    const stored = Number.parseInt(text.slice(148, 154), 8);
    const sum = header.reduce((t, b, i) => t + (i >= 148 && i < 156 ? 0x20 : b), 0);
    expect(stored).toBe(sum);
  });

  it("壊れた入力を拒否する", async () => {
    const writer = new TarWriter(0);
    writer.add("a", bytes(600));
    const good = await asBytes(writer.finish());

    // 途中で切れている
    await expect(readTar(new Blob([good.slice(0, 800)]))).rejects.toThrow(TarError);
    // 終わりの印が無い
    await expect(readTar(new Blob([good.slice(0, 512 + 1024)]))).rejects.toThrow("途中で切れている");
    // ヘッダーが書き換わっている
    const tampered = good.slice();
    tampered[0] = "b".charCodeAt(0);
    await expect(readTar(new Blob([tampered]))).rejects.toThrow("検査の値");
    // tar ではない
    await expect(readTar(new Blob([bytes(2048)]))).rejects.toThrow(TarError);
    await expect(readTar(new Blob([]))).rejects.toThrow(TarError);
  });

  it("入れられない名前・同じ名前を拒否する", () => {
    const writer = new TarWriter(0);
    expect(() => writer.add("日本語.txt", bytes(1))).toThrow(TarError);
    expect(() => writer.add("x".repeat(101), bytes(1))).toThrow(TarError);
    writer.add("a", bytes(1));
    expect(() => writer.add("a", bytes(1))).toThrow(TarError);
  });
});

describe("書き出しのファイル", () => {
  it("組み立てて読み戻すと、データと画像が元に戻る", async () => {
    const progress: string[] = [];
    const tar = await buildBackupTar(sampleData(), fetchFake, { onProgress: ({ done, total }) => progress.push(`${done}/${total}`) });
    expect(progress).toEqual(["0/2", "1/2", "2/2"]);
    const entries = await readTar(tar);
    expect(entries.map((e) => e.name)).toEqual([BACKUP_DATA_ENTRY, `images/${KEY_A}`, `images/${KEY_B}`]);

    const parsed = await parseBackupFile(tar);
    expect(parsed.data).toEqual(sampleData());
    expect(await asBytes(parsed.images.get(KEY_A) ?? new Blob())).toEqual(fakeImages[KEY_A]);
    expect(parsed.images.get(KEY_B)?.type).toBe("image/jpeg");
  });

  it("途中でやめられる", async () => {
    const controller = new AbortController();
    const fetchThenAbort = async (key: string) => {
      controller.abort();
      return fetchFake(key);
    };
    await expect(buildBackupTar(sampleData(), fetchThenAbort, { signal: controller.signal })).rejects.toThrow(CancelledError);
  });

  it("取った画像の大きさが一覧と違えば失敗する", async () => {
    await expect(buildBackupTar(sampleData(), async () => new Blob([bytes(3)]))).rejects.toThrow("大きさ");
  });

  it("版の違うファイル・画像が足りないファイル・data.json の無いファイル・壊れたファイルを拒否する", async () => {
    const other = { ...sampleData(), version: BACKUP_VERSION + 1 };
    await expect(parseBackupFile(await buildBackupTar(other, fetchFake))).rejects.toThrow("版");

    const writer = new TarWriter(0);
    writer.add(BACKUP_DATA_ENTRY, utf8(JSON.stringify(sampleData())));
    writer.add(`images/${KEY_A}`, fakeImages[KEY_A] ?? new Uint8Array());
    await expect(parseBackupFile(writer.finish())).rejects.toThrow("1 枚足りない");

    const noData = new TarWriter(0);
    noData.add("hello.txt", bytes(3));
    await expect(parseBackupFile(noData.finish())).rejects.toThrow("data.json");

    const badJson = new TarWriter(0);
    badJson.add(BACKUP_DATA_ENTRY, utf8("{"));
    await expect(parseBackupFile(badJson.finish())).rejects.toThrow("壊れている");

    const whole = await asBytes(await buildBackupTar(sampleData(), fetchFake));
    await expect(parseBackupFile(new Blob([whole.slice(0, whole.length - 1500)]))).rejects.toThrow("読み取れない");
  });

  it("ファイル名に日付を入れる", () => {
    expect(backupFileName(new Date(2026, 11, 7, 23, 59))).toBe("fukulog-2026-12-07.tar");
  });
});
