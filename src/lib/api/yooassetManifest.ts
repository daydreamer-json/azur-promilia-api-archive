import { readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import PQueue from 'p-queue';
import logger from '../logger.js';

// @types/bun lags behind the Bun runtime; bind the missing surface minimally.
const bunZstd = Bun as unknown as {
  readonly zstdCompressSync: (
    data: Uint8Array | string | ArrayBuffer,
    options?: { readonly level?: number },
  ) => Uint8Array;
};

// Physical `.r` file names are a reversible Base38 codec of PackRes.FileHashKey.
// Big-endian, no padding; the last 12 chars hold u1, the rest holds u0. Stored names are lowercase.
const BASE38_TOC = ' 0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ.';
const BASE38_RADIX = 38n;
const BASE38_U1_CHARS = 12;
const BASE38_MAX_LEN = 24;
const U64_LIMIT = 1n << 63n;

const base38DecodeMap: ReadonlyMap<string, bigint> = new Map(
  [...BASE38_TOC].flatMap((ch, i) =>
    i === 0
      ? []
      : [
          [ch, BigInt(i)],
          [ch.toLowerCase(), BigInt(i)],
        ],
  ),
);

export function encodeBase38(value: bigint): string {
  if (value < 0n || value >= U64_LIMIT) {
    throw new Error(`Value out of range for Base38: ${value}`);
  }
  if (value === 0n) {
    return '';
  }
  let out = '';
  let rest = value;
  while (rest > 0n) {
    const digit = rest % BASE38_RADIX;
    rest /= BASE38_RADIX;
    const ch = BASE38_TOC[Number(digit)];
    if (ch === undefined) {
      throw new Error(`Base38 digit out of range: ${digit}`);
    }
    out = ch + out;
  }
  return out;
}

export function decodeBase38(name: string): bigint {
  if (name.length === 0 || name.length > BASE38_MAX_LEN) {
    throw new Error(`Invalid Base38 name length: ${name.length}`);
  }
  let value = 0n;
  for (const ch of name) {
    const digit = base38DecodeMap.get(ch);
    if (digit === undefined) {
      throw new Error(`Invalid Base38 char: ${ch}`);
    }
    value = value * BASE38_RADIX + digit;
  }
  return value;
}

function splitFileHashKey(fileHashKey: string): { readonly u0: bigint; readonly u1: bigint } {
  if (!/^[0-9a-fA-F]{32}$/.test(fileHashKey)) {
    throw new Error(`Invalid FileHashKey hex: ${fileHashKey}`);
  }
  const u0 = BigInt(`0x${fileHashKey.slice(0, 16)}`);
  const u1 = BigInt(`0x${fileHashKey.slice(16)}`);
  if (u0 >= U64_LIMIT || u1 >= U64_LIMIT) {
    throw new Error(`FileHashKey half out of range: ${fileHashKey}`);
  }
  return { u0, u1 };
}

export function packResKeyToFileName(fileHashKey: string): string {
  const { u0, u1 } = splitFileHashKey(fileHashKey);
  return `${(encodeBase38(u0) + encodeBase38(u1)).toLowerCase()}.r`;
}

export function fileNameToPackResKey(fileName: string): string {
  const base = fileName.endsWith('.r') || fileName.endsWith('.R') ? fileName.slice(0, -2) : fileName;
  // `.r` names are always 17-22 chars; the <=12 single-span form never appears here.
  if (base.length <= BASE38_U1_CHARS || base.length > BASE38_MAX_LEN) {
    throw new Error(`Invalid PackRes file name: ${fileName}`);
  }
  const u0 = decodeBase38(base.slice(0, -BASE38_U1_CHARS));
  const u1 = decodeBase38(base.slice(-BASE38_U1_CHARS));
  return u0.toString(16).padStart(16, '0') + u1.toString(16).padStart(16, '0');
}

// Bundle -> PackRes -> file name.
export function bundleFileName(manifest: YooAssetManifestJson, bundleIndex: number): string {
  const bundle = manifest.bundles[bundleIndex];
  if (bundle === undefined) {
    throw new Error(`Bundle index out of range: ${bundleIndex}`);
  }
  const pack = manifest.packRes[bundle.packResId];
  if (pack === undefined) {
    throw new Error(`PackResId out of range: ${bundle.packResId}`);
  }
  return packResKeyToFileName(pack.fileHashKey);
}

export function packResFileNames(manifest: YooAssetManifestJson): readonly string[] {
  return manifest.packRes.map((pack) => packResKeyToFileName(pack.fileHashKey));
}

export interface YooAssetConvertStats {
  readonly scanned: number;
  readonly wrote: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface YooAssetManifestJson {
  readonly meta: {
    readonly sourceFile: string;
    readonly format: string;
    readonly packageName: string;
    readonly packageVersion: string;
  };
  readonly header: {
    readonly fileVersion: string;
    readonly enableAddressable: number;
    readonly lensInt: number;
    readonly b1: number;
    readonly b2: number;
    readonly buildBundleType: number;
    readonly buildPipeline: string;
    readonly packageName: string;
    readonly packageVersion: string;
    readonly packageNote: string;
  };
  readonly assets: readonly {
    readonly bundleId: number;
    readonly assetPath: number;
    readonly dependStart: number;
    readonly dependCount: number;
    readonly assetTags: number;
    readonly assetIndex: number;
  }[];
  readonly assetDependPool: readonly number[];
  readonly bundles: readonly {
    readonly fileSize: number;
    readonly fileCrc: number;
    readonly fileNameIndex: number;
    readonly dependCount: number;
    readonly referenceOffset: number;
    readonly referenceCount: number;
    readonly includeMainAssetNum: number;
    readonly packResId: number;
    readonly fileOffset: number;
    readonly tags: number;
    readonly bundleIndex: number;
    readonly encrypted: number;
    readonly assetReferenceCount: number;
    readonly reserved1: number;
    readonly reserved2: number;
  }[];
  readonly bundleReferencePool: readonly number[];
  readonly fileHashKeys: readonly string[];
  readonly packRes: readonly {
    readonly packResNameHashKey: string;
    readonly fileHashKey: string;
    readonly fileSize: number;
    readonly packResUid: number;
    readonly fileCrc: number;
  }[];
}

// Field names are PascalCase -> camelCase.
// Hash128Key pairs are folded into one 32-hex string; i64 sizes fit in double (< 2^53).
class ManifestReader {
  private pos = 0;

  public constructor(private readonly view: DataView) {}

  public get position(): number {
    return this.pos;
  }

  public get length(): number {
    return this.view.byteLength;
  }

  public u8(): number {
    const value = this.view.getUint8(this.pos);
    this.pos += 1;
    return value;
  }

  public i32(): number {
    const value = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return value;
  }

  public u32(): number {
    const value = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return value;
  }

  public i64(): number {
    const value = this.view.getBigInt64(this.pos, true);
    this.pos += 8;
    return Number(value);
  }

  public u64hex(): string {
    const value = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return value.toString(16).padStart(16, '0');
  }

  public utf8(): string {
    const len = this.view.getUint16(this.pos, true);
    this.pos += 2;
    const bytes = new Uint8Array(this.view.buffer, this.view.byteOffset + this.pos, len);
    this.pos += len;
    return new TextDecoder().decode(bytes);
  }

  public bytesHex(count: number): string {
    let out = '';
    for (let i = 0; i < count; i += 1) {
      out += this.view
        .getUint8(this.pos + i)
        .toString(16)
        .padStart(2, '0');
    }
    this.pos += count;
    return out;
  }
}

export function parseYooAssetManifest(raw: Uint8Array, sourceFile: string): YooAssetManifestJson {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const r = new ManifestReader(view);
  if (r.u8() !== 0x4f || r.u8() !== 0x4f || r.u8() !== 0x59 || r.u8() !== 0x00) {
    throw new Error('Bad magic (expected OOY\\0)');
  }
  const fileVersion = r.utf8();
  if (fileVersion !== '2.3.1') {
    throw new Error(`Unsupported FileVersion: ${fileVersion}`);
  }
  const header = {
    fileVersion,
    enableAddressable: r.u8(),
    lensInt: r.i32(),
    b1: r.u8(),
    b2: r.u8(),
    buildBundleType: r.i32(),
    buildPipeline: r.utf8(),
    packageName: r.utf8(),
    packageVersion: r.utf8(),
    packageNote: r.utf8(),
  };

  const assetCount = r.i32();
  const assets: YooAssetManifestJson['assets'][number][] = [];
  for (let i = 0; i < assetCount; i += 1) {
    assets.push({
      bundleId: r.i32(),
      assetPath: r.i32(),
      dependStart: r.i32(),
      dependCount: r.i32(),
      assetTags: r.u32(),
      assetIndex: r.i32(),
    });
  }

  const dependCount = r.i32();
  const assetDependPool: number[] = [];
  for (let i = 0; i < dependCount; i += 1) {
    assetDependPool.push(r.i32());
  }

  const bundleCount = r.i32();
  const bundles: YooAssetManifestJson['bundles'][number][] = [];
  for (let i = 0; i < bundleCount; i += 1) {
    bundles.push({
      fileSize: r.i64(),
      fileCrc: r.u32(),
      fileNameIndex: r.i32(),
      dependCount: r.i32(),
      referenceOffset: r.i32(),
      referenceCount: r.i32(),
      includeMainAssetNum: r.i32(),
      packResId: r.u32(),
      fileOffset: r.i64(),
      tags: r.u32(),
      bundleIndex: r.i32(),
      encrypted: r.u8(),
      assetReferenceCount: r.u8(),
      reserved1: r.u8(),
      reserved2: r.u8(),
    });
  }

  const refCount = r.i32();
  const bundleReferencePool: number[] = [];
  for (let i = 0; i < refCount; i += 1) {
    bundleReferencePool.push(r.i32());
  }

  const hashCount = r.i32();
  const fileHashKeys: string[] = [];
  for (let i = 0; i < hashCount; i += 1) {
    fileHashKeys.push(r.bytesHex(16));
  }

  const packResCount = r.i32();
  const packRes: YooAssetManifestJson['packRes'][number][] = [];
  for (let i = 0; i < packResCount; i += 1) {
    packRes.push({
      packResNameHashKey: r.u64hex() + r.u64hex(),
      fileHashKey: r.u64hex() + r.u64hex(),
      fileSize: r.i64(),
      packResUid: r.u32(),
      fileCrc: r.u32(),
    });
  }

  if (r.position !== r.length) {
    throw new Error(`Trailing bytes: pos=${r.position} len=${r.length}`);
  }
  return {
    meta: {
      sourceFile,
      format: '2.3.1+lens',
      packageName: header.packageName,
      packageVersion: header.packageVersion,
    },
    header,
    assets,
    assetDependPool,
    bundles,
    bundleReferencePool,
    fileHashKeys,
    packRes,
  };
}

export function manifestJsonPath(bytesPath: string): string {
  return `${bytesPath}.json.zst`;
}

async function collectBytesFiles(dir: string): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries.toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const nested of await collectBytesFiles(full)) {
        out.push(nested);
      }
    } else if (entry.isFile() && entry.name.startsWith('0release_') && entry.name.endsWith('.bytes')) {
      out.push(full);
    }
  }
  return out;
}

export async function convertYooAssetManifests(
  outputDir: string,
  options: { readonly concurrency: number },
): Promise<YooAssetConvertStats> {
  const files = await collectBytesFiles(path.join(outputDir, 'raw'));
  const queue = new PQueue({ concurrency: Math.max(1, Math.floor(options.concurrency)) });
  let wrote = 0;
  let skipped = 0;
  let failed = 0;
  for (const bytesPath of files) {
    queue.add(async () => {
      const derivedPath = manifestJsonPath(bytesPath);
      try {
        const src = Bun.file(bytesPath);
        const dst = Bun.file(derivedPath);
        if ((await dst.exists()) && dst.lastModified >= src.lastModified && dst.lastModified > 0) {
          skipped += 1;
          return;
        }
        const raw = gunzipSync(Buffer.from(await src.bytes()));
        const manifest = parseYooAssetManifest(raw, path.basename(bytesPath));
        await Bun.write(derivedPath, bunZstd.zstdCompressSync(Buffer.from(JSON.stringify(manifest), 'utf8')));
        wrote += 1;
        logger.info(`Converted YooAsset manifest ${path.basename(bytesPath)} (assets=${manifest.assets.length})`);
      } catch (error) {
        failed += 1;
        logger.warn(`YooAsset manifest convert failed, skipping (${bytesPath}):`, error);
      }
    });
  }
  await queue.onIdle();
  return { scanned: files.length, wrote, skipped, failed };
}
