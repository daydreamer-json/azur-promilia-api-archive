import path from 'node:path';
import PQueue from 'p-queue';
import { downloadRawFile } from '../io.js';
import logger from '../logger.js';
import { collectYooAssetInputs, readSnapshots, type YooAssetRawOptions } from './yooasset.js';

export interface LauncherAssetsStats {
  readonly attempted: number;
  readonly wrote: number;
  readonly failed: number;
}

type UrlPredicate = (url: string) => boolean;

const isHttpUrl: UrlPredicate = (url) => url.startsWith('http://') || url.startsWith('https://');

// installation_protocol is only archived when it points at an HTML file;
// today it is always empty, so anything else there is not a file download.
const isHtmlFileUrl: UrlPredicate = (url) => {
  if (!isHttpUrl(url)) {
    return false;
  }
  try {
    const { pathname } = new URL(url);
    return pathname.endsWith('.html') || pathname.endsWith('.htm');
  } catch {
    return false;
  }
};

// Known image-bearing fields per category. thumbnail may be a string or a
// string array, so values under a matched key are flattened recursively.
// Anything not listed here (news `link`, terms URLs, captions) is left alone.
const LAUNCHER_CATEGORY_FIELDS: Readonly<Record<string, ReadonlyMap<string, UrlPredicate>>> = {
  'operations-resource': new Map<string, UrlPredicate>([
    ['banner_img', isHttpUrl],
    ['thumbnail', isHttpUrl],
  ]),
  'base-config': new Map<string, UrlPredicate>([['launcher_background_img', isHttpUrl]]),
  'installation-config': new Map<string, UrlPredicate>([
    ['installer_background_img', isHttpUrl],
    ['installation_protocol', isHtmlFileUrl],
  ]),
};

function collectStrings(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) {
      collectStrings(item, out);
    }
  }
}

function collectKnownFieldUrls(value: unknown, fields: ReadonlyMap<string, UrlPredicate>, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectKnownFieldUrls(item, fields, out);
    }
    return;
  }
  if (typeof value !== 'object' || value === null) {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const predicate = fields.get(key);
    if (predicate !== undefined) {
      const strings = new Set<string>();
      collectStrings(item, strings);
      for (const url of strings) {
        if (predicate(url)) {
          out.add(url);
        }
      }
    }
    collectKnownFieldUrls(item, fields, out);
  }
}

function collectAnnouncementHtmlPaths(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectAnnouncementHtmlPaths(item, out);
    }
    return;
  }
  if (typeof value !== 'object' || value === null) {
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'content' && typeof item === 'string') {
      const pathOnly = /^https?:\/\/[^/]+(\/.*)$/.exec(item)?.[1] ?? item;
      if (pathOnly.startsWith('/project-3/') || pathOnly.startsWith('project-3/')) {
        const trimmed = pathOnly.startsWith('/') ? pathOnly.slice(1) : pathOnly;
        if (trimmed.endsWith('.html') || trimmed.endsWith('.htm')) {
          out.add(trimmed);
        }
      }
    }
    collectAnnouncementHtmlPaths(item, out);
  }
}

async function downloadFirstCandidate(
  candidates: readonly string[],
  outputDir: string,
  options: YooAssetRawOptions,
): Promise<{ readonly localPath: string; readonly isWrote: boolean } | undefined> {
  for (const url of candidates) {
    let localPath: string;
    let isWrote: boolean;
    try {
      const dl = await downloadRawFile(url, outputDir, options);
      localPath = dl.localPath;
      isWrote = dl.isWrote;
    } catch (error) {
      logger.warn(`Launcher asset download failed, trying next candidate (${url}):`, error);
      continue;
    }
    // downloadRawFile swallows 404/403 without writing a file, so existence
    // of the local file (not isWrote) decides whether this candidate worked.
    if (await Bun.file(localPath).exists()) {
      return { localPath, isWrote };
    }
  }
  return undefined;
}

// shortcut: only <img src="project-3/..."> is followed inside announcement
// HTML. All 33 archived HTML files reference images only (no css/js), so a
// regex is enough; upgrade to a parser if other tags start appearing.
const IMG_SRC_PATTERN = /<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')/gi;

function collectHtmlImageSrcs(html: string, out: Set<string>): void {
  for (const match of html.matchAll(IMG_SRC_PATTERN)) {
    const src = match[1] ?? match[2];
    if (src !== undefined && src !== '') {
      out.add(src);
    }
  }
}

export async function collectLauncherAssetUrls(outputDir: string): Promise<ReadonlySet<string>> {
  const urls = new Set<string>();
  for (const [category, fields] of Object.entries(LAUNCHER_CATEGORY_FIELDS)) {
    const scopeDir = path.join(outputDir, 'api', 'launcher', category);
    const payloads = await readSnapshots(path.join(scopeDir, 'history'), scopeDir);
    for (const payload of payloads) {
      const rsp =
        typeof payload === 'object' && payload !== null && 'rsp' in payload
          ? (payload as { readonly rsp?: unknown }).rsp
          : payload;
      collectKnownFieldUrls(rsp, fields, urls);
    }
  }
  return urls;
}

export async function fetchLauncherRawAssets(
  outputDir: string,
  options: YooAssetRawOptions,
): Promise<LauncherAssetsStats> {
  const queue = new PQueue({ concurrency: Math.max(1, Math.floor(options.concurrency)) });
  let wrote = 0;
  let failed = 0;

  const directUrls = await collectLauncherAssetUrls(outputDir);
  for (const url of directUrls) {
    queue.add(async () => {
      const dl = await downloadFirstCandidate([url], outputDir, options);
      if (dl === undefined) {
        failed += 1;
        logger.warn(`Launcher asset not found: ${url}`);
        return;
      }
      if (dl.isWrote) {
        wrote += 1;
      }
    });
  }

  // Announcement HTML paths are relative to the CDN origin, not to the
  // getcdn base (which already ends in /project-3/ and would double it).
  const { bases } = await collectYooAssetInputs(outputDir);
  const origins: string[] = [];
  const seenOrigins = new Set<string>();
  for (const base of bases) {
    try {
      const origin = new URL(base).origin;
      if (!seenOrigins.has(origin)) {
        seenOrigins.add(origin);
        origins.push(origin);
      }
    } catch {
      logger.warn(`Skipping unusable CDN base: ${base}`);
    }
  }

  const announceDir = path.join(outputDir, 'api', 'version', 'announce');
  const announcePayloads = await readSnapshots(path.join(announceDir, 'history'), announceDir);
  const htmlPaths = new Set<string>();
  for (const payload of announcePayloads) {
    const rsp =
      typeof payload === 'object' && payload !== null && 'rsp' in payload
        ? (payload as { readonly rsp?: unknown }).rsp
        : payload;
    collectAnnouncementHtmlPaths(rsp, htmlPaths);
  }

  const htmlLocalPaths: string[] = [];
  for (const htmlPath of htmlPaths) {
    const candidates = origins.map((origin) => `${origin}/${htmlPath}`);
    if (candidates.length === 0) {
      failed += 1;
      logger.warn(`Announcement HTML has no CDN base to resolve against: ${htmlPath}`);
      continue;
    }
    queue.add(async () => {
      const dl = await downloadFirstCandidate(candidates, outputDir, options);
      if (dl === undefined) {
        failed += 1;
        logger.warn(`Announcement HTML not found on any base: ${htmlPath}`);
        return;
      }
      if (dl.isWrote) {
        wrote += 1;
      }
      htmlLocalPaths.push(dl.localPath);
    });
  }
  await queue.onIdle();

  // Images referenced from the downloaded announcement HTML.
  const imageSrcs = new Set<string>();
  for (const htmlLocalPath of htmlLocalPaths) {
    try {
      collectHtmlImageSrcs(await Bun.file(htmlLocalPath).text(), imageSrcs);
    } catch (error) {
      logger.warn(`Announcement HTML not readable, skipping image scan (${htmlLocalPath}):`, error);
    }
  }

  let innerAttempted = 0;
  for (const src of imageSrcs) {
    let candidates: readonly string[];
    if (isHttpUrl(src)) {
      if (directUrls.has(src)) {
        continue;
      }
      candidates = [src];
    } else if (src.startsWith('project-3/')) {
      candidates = origins.map((origin) => `${origin}/${src}`);
      if (candidates.length === 0) {
        failed += 1;
        continue;
      }
    } else {
      // External or site-relative references inside HTML are not archived.
      continue;
    }
    innerAttempted += 1;
    queue.add(async () => {
      const dl = await downloadFirstCandidate(candidates, outputDir, options);
      if (dl === undefined) {
        failed += 1;
        logger.warn(`Announcement HTML image not found on any base: ${src}`);
        return;
      }
      if (dl.isWrote) {
        wrote += 1;
      }
    });
  }
  await queue.onIdle();

  return { attempted: directUrls.size + htmlPaths.size + innerAttempted, wrote, failed };
}
