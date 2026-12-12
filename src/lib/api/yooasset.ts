import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import PQueue from 'p-queue';
import { z } from 'zod';
import { downloadRawFile } from '../io.js';
import logger from '../logger.js';

export interface YooAssetRawOptions {
  readonly userAgent: string;
  readonly timeout: number;
  readonly retryCount: number;
  readonly concurrency: number;
}

export interface YooAssetFetchStats {
  readonly attempted: number;
  readonly wrote: number;
  readonly verified: number;
  readonly failed: number;
}

// AllPackageNames order: static first, then the 4 hotfix targets.
export const YOOASSET_PACKAGE_SHORTS = ['static', 'raw_streaming', 'raw_nostreaming', 'raw_base', 'default'] as const;

export type YooAssetPackageShort = (typeof YOOASSET_PACKAGE_SHORTS)[number];

export interface YooAssetTarget {
  readonly short: YooAssetPackageShort;
  readonly version: string;
}

const releaseHotSchema = z.string().regex(/^\d+(\.\d+){4}$/);
const snapshotSchema = z.object({ rsp: z.unknown() }).catchall(z.unknown());
const patchRspSchema = z.object({ code: z.number(), data: z.unknown().optional() }).catchall(z.unknown());
const hotSlotsHolderSchema = z.object({ hotSlots: z.unknown().optional() }).catchall(z.unknown());
const hotSlotsSchema = z.object({ releaseHot: z.string() }).catchall(z.unknown());
const getCdnDataSchema = z
  .object({ cdn: z.string().optional(), cdnBak: z.array(z.string()).optional() })
  .catchall(z.unknown());

export function parseReleaseHot(value: unknown): readonly string[] | null {
  const parsed = releaseHotSchema.safeParse(value);
  if (!parsed.success) {
    return null;
  }
  return parsed.data.split('.');
}

export function targetsFromReleaseHot(releaseHot: string): readonly YooAssetTarget[] | null {
  const parts = parseReleaseHot(releaseHot);
  if (parts === null) {
    return null;
  }
  const targets: YooAssetTarget[] = [];
  for (let i = 0; i < YOOASSET_PACKAGE_SHORTS.length; i += 1) {
    const short = YOOASSET_PACKAGE_SHORTS[i];
    const version = parts[i];
    if (short === undefined || version === undefined) {
      return null;
    }
    targets.push({ short, version });
  }
  return targets;
}

export function manifestFileName(short: YooAssetPackageShort, version: string): string {
  return `0release_${short}_package_${version}`;
}

export function manifestUrls(
  cdnBase: string,
  short: YooAssetPackageShort,
  version: string,
): { readonly hashUrl: string; readonly bytesUrl: string; readonly versionUrl: string } {
  const base = `${cdnBase.replace(/\/+$/, '')}/jp/windows`;
  const file = manifestFileName(short, version);
  return { hashUrl: `${base}/${file}.hash`, bytesUrl: `${base}/${file}.bytes`, versionUrl: `${base}/${file}.version` };
}

function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}

export async function readSnapshots(historyDir: string, scopeDir: string): Promise<unknown[]> {
  let entries: readonly string[];
  try {
    entries = await readdir(historyDir);
  } catch {
    entries = [];
  }
  const files = entries.filter((entry) => entry.endsWith('.json') && entry !== 'index.json').toSorted();
  if (files.length === 0) {
    const latest = Bun.file(path.join(scopeDir, 'latest.json'));
    if (await latest.exists()) {
      try {
        return [await latest.json()];
      } catch {
        logger.warn(`Skipping unreadable snapshot: ${path.join(scopeDir, 'latest.json')}`);
      }
    }
    return [];
  }
  const payloads: unknown[] = [];
  for (const file of files) {
    const filePath = path.join(historyDir, file);
    try {
      payloads.push(await Bun.file(filePath).json());
    } catch {
      logger.warn(`Skipping unreadable snapshot: ${filePath}`);
    }
  }
  return payloads;
}

export async function collectYooAssetInputs(
  outputDir: string,
): Promise<{ readonly targets: readonly YooAssetTarget[]; readonly bases: readonly string[] }> {
  const patchDir = path.join(outputDir, 'api', 'version', 'patch');
  const getcdnDir = path.join(outputDir, 'api', 'version', 'getcdn');
  const [patchPayloads, getcdnPayloads] = await Promise.all([
    readSnapshots(path.join(patchDir, 'history'), patchDir),
    readSnapshots(path.join(getcdnDir, 'history'), getcdnDir),
  ]);

  const seenTargets = new Set<string>();
  const targets: YooAssetTarget[] = [];
  for (const payload of patchPayloads) {
    const snapshot = snapshotSchema.safeParse(payload);
    if (!snapshot.success) {
      continue;
    }
    const rsp = patchRspSchema.safeParse(snapshot.data.rsp);
    if (!rsp.success || rsp.data.code !== 0 || rsp.data.data === undefined) {
      continue;
    }
    const holder = hotSlotsHolderSchema.safeParse(rsp.data.data);
    if (!holder.success || holder.data.hotSlots === undefined) {
      continue;
    }
    const hotSlots = hotSlotsSchema.safeParse(holder.data.hotSlots);
    if (!hotSlots.success) {
      continue;
    }
    const parsed = targetsFromReleaseHot(hotSlots.data.releaseHot);
    if (parsed === null) {
      continue;
    }
    for (const target of parsed) {
      const key = `${target.short}@${target.version}`;
      if (seenTargets.has(key)) {
        continue;
      }
      seenTargets.add(key);
      targets.push(target);
    }
  }

  const primaries: string[] = [];
  const seenPrimaries = new Set<string>();
  const fallbacks: string[] = [];
  const seenFallbacks = new Set<string>();
  for (const payload of getcdnPayloads) {
    const snapshot = snapshotSchema.safeParse(payload);
    if (!snapshot.success) {
      continue;
    }
    const rsp = patchRspSchema.safeParse(snapshot.data.rsp);
    if (!rsp.success || rsp.data.code !== 0 || rsp.data.data === undefined) {
      continue;
    }
    const data = getCdnDataSchema.safeParse(rsp.data.data);
    if (!data.success) {
      continue;
    }
    if (data.data.cdn !== undefined && isHttpUrl(data.data.cdn) && !seenPrimaries.has(data.data.cdn)) {
      seenPrimaries.add(data.data.cdn);
      primaries.push(data.data.cdn);
    }
    for (const bak of data.data.cdnBak ?? []) {
      if (isHttpUrl(bak) && !seenPrimaries.has(bak) && !seenFallbacks.has(bak)) {
        seenFallbacks.add(bak);
        fallbacks.push(bak);
      }
    }
  }

  const order = new Map<YooAssetPackageShort, number>(YOOASSET_PACKAGE_SHORTS.map((short, i) => [short, i]));
  targets.sort((a, b) => a.version.localeCompare(b.version) || (order.get(a.short) ?? 0) - (order.get(b.short) ?? 0));
  primaries.sort();
  fallbacks.sort();
  return { targets, bases: [...primaries, ...fallbacks] };
}

async function verifyManifest(hashPath: string, bytesPath: string): Promise<boolean> {
  const expected = (await Bun.file(hashPath).text()).trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(expected)) {
    logger.warn(`Unexpected .hash format, skipping verify: ${hashPath}`);
    return false;
  }
  let raw: Buffer;
  try {
    raw = gunzipSync(Buffer.from(await Bun.file(bytesPath).bytes()));
  } catch {
    logger.warn(`Gunzip failed, skipping verify: ${bytesPath}`);
    return false;
  }
  const actual = createHash('md5').update(raw).digest('hex');
  if (actual !== expected) {
    logger.warn(`Manifest md5 mismatch: ${bytesPath} (expected=${expected} actual=${actual})`);
    return false;
  }
  return true;
}

export async function fetchYooAssetManifests(
  outputDir: string,
  options: YooAssetRawOptions,
): Promise<YooAssetFetchStats> {
  const { targets, bases } = await collectYooAssetInputs(outputDir);
  if (targets.length === 0 || bases.length === 0) {
    logger.warn(`No YooAsset targets (targets=${targets.length} bases=${bases.length}), skipping`);
    return { attempted: 0, wrote: 0, verified: 0, failed: 0 };
  }
  const queue = new PQueue({ concurrency: Math.max(1, Math.floor(options.concurrency)) });
  let wrote = 0;
  let verified = 0;
  let failed = 0;
  for (const target of targets) {
    queue.add(async () => {
      for (const base of bases) {
        const { hashUrl, bytesUrl, versionUrl } = manifestUrls(base, target.short, target.version);
        let hashPath: string;
        try {
          const hashDl = await downloadRawFile(hashUrl, outputDir, options);
          hashPath = hashDl.localPath;
          if (hashDl.isWrote) {
            wrote += 1;
          }
        } catch (error) {
          logger.warn(`YooAsset .hash download failed, trying next base (${hashUrl}):`, error);
          continue;
        }
        if (!(await Bun.file(hashPath).exists())) {
          continue;
        }
        let bytesPath: string;
        try {
          const bytesDl = await downloadRawFile(bytesUrl, outputDir, options);
          bytesPath = bytesDl.localPath;
          if (bytesDl.isWrote) {
            wrote += 1;
          }
        } catch (error) {
          logger.warn(`YooAsset .bytes download failed, trying next base (${bytesUrl}):`, error);
          continue;
        }
        if (!(await Bun.file(bytesPath).exists())) {
          continue;
        }
        if (await verifyManifest(hashPath, bytesPath)) {
          verified += 1;
        }
        let versionPath: string;
        try {
          const versionDl = await downloadRawFile(versionUrl, outputDir, options);
          versionPath = versionDl.localPath;
          if (versionDl.isWrote) {
            wrote += 1;
          }
        } catch (error) {
          logger.warn(`YooAsset .version download failed, trying next base (${versionUrl}):`, error);
          continue;
        }
        if (!(await Bun.file(versionPath).exists())) {
          continue;
        }
        logger.info(`Fetched YooAsset manifest ${manifestFileName(target.short, target.version)}`);
        return;
      }
      failed += 1;
      logger.warn(`YooAsset manifest not found on any base: ${manifestFileName(target.short, target.version)}`);
    });
  }
  await queue.onIdle();
  return { attempted: targets.length, wrote, verified, failed };
}
