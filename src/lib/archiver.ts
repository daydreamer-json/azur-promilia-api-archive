import { isDeepStrictEqual } from 'node:util';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { DateTime } from 'luxon';
import PQueue from 'p-queue';
import ky from 'ky';
import { LauncherApi } from './api/index.js';
import { extractEmbeddedJson } from './api/embeddedJson.js';
import { fetchYooAssetManifests } from './api/yooasset.js';
import { convertYooAssetManifests } from './api/yooassetManifest.js';
import type { Config } from './config.js';
import { downloadRawFile, saveSnapshot, saveSnapshotWithFixedId } from './io.js';
import logger from './logger.js';
import { launcher as launcherSchemas, pkg as pkgSchemas } from './api/schemas/index.js';

export interface ArchiverOptions {
  readonly outputDir: string;
}

// Top-level volatile keys excluded from version snapshot diff/hash.
const versionIgnoreKeys = ['timestamp'] as const;

const EMBEDDED_JSON_CATEGORY = 'game-embedded-json';
const RESOURCES_ASSETS_PATH = '/AzurPromiliaJP_Data/resources.assets';

interface RawOptions {
  readonly userAgent: string;
  readonly timeout: number;
  readonly retryCount: number;
}

interface GameConfigGeneration {
  readonly id: string;
  readonly updatedAt: string;
  readonly version: string;
  readonly filePath: string;
}

export class Archiver {
  private readonly queue: PQueue;

  public constructor(
    private readonly config: Config,
    private readonly options: ArchiverOptions,
  ) {
    this.queue = new PQueue({ concurrency: config.threadCount.network });
  }

  public async run(): Promise<void> {
    // P0: launcher version bootstrap (everything else depends on it).
    const bootstrapApi = new LauncherApi(this.config, { launcherVersion: '0.0.0' });
    const latestYml = await bootstrapApi.pkg.fetchLatestYml();
    const launcherVersion = latestYml.parsed.version;
    logger.info(`Launcher version resolved from latest.yml: ${launcherVersion}`);

    const api = new LauncherApi(this.config, { launcherVersion });
    const outputDir = this.options.outputDir;
    const rawOptions = {
      userAgent: this.config.network.userAgent.axios,
      timeout: this.config.network.timeout,
      retryCount: this.config.network.retryCount,
    };

    await this.saveLatestYml(outputDir, latestYml.raw, latestYml.parsed, latestYml.url);

    // P1: launcher APIs, then every game-config generation's manifest.
    const downloadCdn = await this.fetchLauncherApis(api, outputDir, rawOptions);

    const gameConfig = await api.launcher.getGameConfig();
    const gameWrote = await saveSnapshot({ outputDir, category: 'game-config', req: {}, rsp: gameConfig });
    logger.info(`Fetched game-config v${gameConfig.game_latest_version} (wrote=${gameWrote.wrote})`);
    const generations = await this.listGameConfigGenerations(outputDir);
    logger.info(`Game-config generations: ${generations.map((gen) => gen.version).join(', ')}`);

    // P2: raw game binaries (resources.assets only, primary CDN then backup).
    const manifests = new Map<string, pkgSchemas.Manifest>();
    for (const gen of generations) {
      try {
        const manifest = await this.ensureGameManifest(api, outputDir, rawOptions, gen);
        if (manifest !== undefined) {
          manifests.set(gen.id, manifest);
        }
      } catch (error) {
        logger.warn(`game manifest backfill failed, skipping (${gen.version}):`, error);
      }
    }
    for (const gen of generations) {
      const manifest = manifests.get(gen.id);
      if (manifest === undefined) {
        continue;
      }
      try {
        await this.ensureEmbeddedJson(outputDir, rawOptions, downloadCdn, gen, manifest);
      } catch (error) {
        logger.warn(`embedded JSON archive failed, skipping (${gen.version}):`, error);
      }
    }

    // P3: version APIs. Prefer game-embedded-json values when archived,
    // fall back to config file values otherwise.
    const versionApi = await this.resolveVersionApi(outputDir, launcherVersion);
    await this.fetchVersionApis(versionApi, outputDir);

    // P4: YooAsset manifests (depend on version patch/getcdn history).
    try {
      const yooStats = await fetchYooAssetManifests(outputDir, {
        ...rawOptions,
        concurrency: this.config.threadCount.network,
      });
      logger.info(
        `Fetched YooAsset manifests (targets=${yooStats.attempted} wrote=${yooStats.wrote} verified=${yooStats.verified} failed=${yooStats.failed})`,
      );
    } catch (error) {
      logger.warn('YooAsset manifest fetch failed, skipping:', error);
    }

    try {
      const convStats = await convertYooAssetManifests(outputDir, {
        concurrency: this.config.threadCount.network,
      });
      logger.info(
        `Converted YooAsset manifests (scanned=${convStats.scanned} wrote=${convStats.wrote} skipped=${convStats.skipped} failed=${convStats.failed})`,
      );
    } catch (error) {
      logger.warn('YooAsset manifest convert failed, skipping:', error);
    }
  }

  private async fetchLauncherApis(
    api: LauncherApi,
    outputDir: string,
    rawOptions: RawOptions,
  ): Promise<launcherSchemas.DownloadCdn> {
    let downloadCdn: launcherSchemas.DownloadCdn | undefined;
    const tasks: Array<() => Promise<void>> = [
      async () => {
        const rsp = await api.launcher.getAdvancedConfig();
        const { wrote } = await saveSnapshot({ outputDir, category: 'advanced-config', req: {}, rsp });
        logger.info(`Fetched advanced-config (wrote=${wrote})`);
      },
      async () => {
        const rsp = await api.launcher.getBaseConfig();
        const { wrote } = await saveSnapshot({ outputDir, category: 'base-config', req: {}, rsp });
        logger.info(`Fetched base-config (wrote=${wrote})`);
        if (rsp.launcher_background_img !== '') {
          const dl = await downloadRawFile(rsp.launcher_background_img, outputDir, rawOptions);
          logger.info(`Background image raw (wrote=${dl.isWrote})`);
        }
      },
      async () => {
        const rsp = await api.launcher.getOperationsResource();
        const { wrote } = await saveSnapshot({ outputDir, category: 'operations-resource', req: {}, rsp });
        logger.info(`Fetched operations-resource (wrote=${wrote})`);
      },
      async () => {
        const rsp = await api.launcher.getSocialMediaResource();
        const { wrote } = await saveSnapshot({ outputDir, category: 'social-media-resource', req: {}, rsp });
        logger.info(`Fetched social-media-resource (wrote=${wrote})`);
      },
      async () => {
        try {
          const rsp = await api.launcher.getInstallationConfig();
          const { wrote } = await saveSnapshot({ outputDir, category: 'installation-config', req: {}, rsp });
          logger.info(`Fetched installation-config (wrote=${wrote})`);
          if (typeof rsp.installer_background_img === 'string' && rsp.installer_background_img !== '') {
            const dl = await downloadRawFile(rsp.installer_background_img, outputDir, rawOptions);
            logger.info(`Installer background raw (wrote=${dl.isWrote})`);
          }
        } catch (error) {
          logger.warn('installation-config trial request failed, skipping:', error);
        }
      },
      async () => {
        const rsp = await api.launcher.getDownloadCdn();
        const { wrote } = await saveSnapshot({ outputDir, category: 'download-cdn', req: {}, rsp });
        logger.info(`Fetched download-cdn (wrote=${wrote})`);
        downloadCdn = rsp;
      },
    ];

    for (const task of tasks) {
      this.queue.add(task);
    }
    await this.queue.onIdle();
    if (downloadCdn === undefined) {
      throw new Error('download-cdn fetch failed');
    }
    return downloadCdn;
  }

  private async resolveVersionApi(outputDir: string, launcherVersion: string): Promise<LauncherApi> {
    const params = await this.readEmbeddedVersionParams(outputDir);
    if (params === undefined) {
      logger.info('Version params source: config file (no usable game-embedded-json)');
      return new LauncherApi(this.config, { launcherVersion });
    }
    logger.info(`Version params source: game-embedded-json (gameVersion=${params.gameVersion})`);
    return new LauncherApi({ ...this.config, version: { ...this.config.version, ...params } }, { launcherVersion });
  }

  private async readEmbeddedVersionParams(outputDir: string): Promise<
    | {
        readonly zoneId: number;
        readonly buildPipe: number;
        readonly jobName: string;
        readonly gameVersion: string;
      }
    | undefined
  > {
    // channel is intentionally not taken from the bootstrap JSON: observed
    // client traffic sends "alpha_debug" (the JSON default "ob1.0_jp" is unused
    // in version requests and yields a different announce feed / empty pkgUrl).
    const latestPath = path.join(outputDir, 'api', 'launcher', EMBEDDED_JSON_CATEGORY, 'latest.json');
    if (!(await Bun.file(latestPath).exists())) {
      return undefined;
    }
    try {
      const payload = (await Bun.file(latestPath).json()) as { readonly rsp?: Record<string, unknown> };
      const rsp = payload.rsp ?? {};
      const zoneId = typeof rsp['zoneId'] === 'number' ? rsp['zoneId'] : Number(rsp['zoneId']);
      const buildPipe = typeof rsp['buildPipe'] === 'number' ? rsp['buildPipe'] : Number(rsp['buildPipe']);
      const jobName = rsp['jobName'];
      const gameVersion = rsp['appVersion'];
      if (
        !Number.isFinite(zoneId) ||
        !Number.isFinite(buildPipe) ||
        typeof jobName !== 'string' ||
        jobName === '' ||
        typeof gameVersion !== 'string' ||
        gameVersion === ''
      ) {
        logger.warn('game-embedded-json has unusable version params, falling back to config');
        return undefined;
      }
      return { zoneId, buildPipe, jobName, gameVersion };
    } catch {
      logger.warn('game-embedded-json not readable, falling back to config version params');
      return undefined;
    }
  }

  private async fetchVersionApis(api: LauncherApi, outputDir: string): Promise<void> {
    try {
      const { body, rsp } = await api.version.postPatch();
      const { wrote } = await saveSnapshot({
        outputDir,
        scope: 'version',
        category: 'patch',
        req: body,
        rsp,
        ignoreKeys: versionIgnoreKeys,
      });
      logger.info(`Fetched version/patch code=${rsp.code} (wrote=${wrote})`);
    } catch (error) {
      logger.warn('version/patch request failed, skipping:', error);
    }
    try {
      const { body, rsp } = await api.version.postGetCdn();
      const { wrote } = await saveSnapshot({
        outputDir,
        scope: 'version',
        category: 'getcdn',
        req: body,
        rsp,
        ignoreKeys: versionIgnoreKeys,
      });
      logger.info(`Fetched version/getcdn code=${rsp.code} (wrote=${wrote})`);
    } catch (error) {
      logger.warn('version/getcdn request failed, skipping:', error);
    }
    try {
      const { body, rsp } = await api.version.postAnnounce();
      const { wrote } = await saveSnapshot({
        outputDir,
        scope: 'version',
        category: 'announce',
        req: body,
        rsp,
        ignoreKeys: versionIgnoreKeys,
      });
      logger.info(`Fetched version/announce code=${rsp.code} (wrote=${wrote})`);
    } catch (error) {
      logger.warn('version/announce request failed, skipping:', error);
    }
    try {
      const { body, rsp } = await api.version.postPredownloadConf();
      const { wrote } = await saveSnapshot({
        outputDir,
        scope: 'version',
        category: 'predownloadconf',
        req: body,
        rsp,
        ignoreKeys: versionIgnoreKeys,
      });
      logger.info(`Fetched version/predownloadconf code=${rsp.code} (wrote=${wrote})`);
    } catch (error) {
      logger.warn('version/predownloadconf request failed, skipping:', error);
    }
  }

  private async listGameConfigGenerations(outputDir: string): Promise<readonly GameConfigGeneration[]> {
    const dir = path.join(outputDir, 'api', 'launcher', 'game-config');
    const historyDir = path.join(dir, 'history');
    let files: readonly string[];
    try {
      files = (await readdir(historyDir)).filter((f) => f.endsWith('.json') && f !== 'index.json').toSorted();
    } catch {
      files = [];
    }
    const generations: GameConfigGeneration[] = [];
    for (const file of files) {
      const gen = await this.parseGameConfigSnapshot(path.join(historyDir, file));
      if (gen === undefined) {
        logger.warn(`Skipping unreadable game-config snapshot: ${file}`);
        continue;
      }
      generations.push({ ...gen, id: file.replace(/\.json$/, '') });
    }
    if (generations.length === 0) {
      const latestFile = Bun.file(path.join(dir, 'latest.json'));
      if (await latestFile.exists()) {
        try {
          const gen = await this.parseGameConfigSnapshot(path.join(dir, 'latest.json'));
          if (gen !== undefined) {
            const stamp = DateTime.fromISO(gen.updatedAt).toUTC().toFormat("yyyy-MM-dd'T'HH-mm-ss-SSS'Z'") || 'unknown';
            generations.push({ ...gen, id: `${stamp}-00000000` });
          }
        } catch {
          logger.warn('Skipping unreadable game-config latest.json');
        }
      }
    }
    return generations.toSorted((a, b) => (a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : 0));
  }

  private async parseGameConfigSnapshot(filePath: string): Promise<Omit<GameConfigGeneration, 'id'> | undefined> {
    try {
      const payload = (await Bun.file(filePath).json()) as {
        readonly rsp?: {
          readonly game_latest_version?: unknown;
          readonly game_latest_file_path?: unknown;
        };
        readonly updatedAt?: unknown;
      };
      if (
        typeof payload.rsp?.game_latest_version !== 'string' ||
        typeof payload.rsp?.game_latest_file_path !== 'string' ||
        typeof payload.updatedAt !== 'string'
      ) {
        return undefined;
      }
      return {
        updatedAt: payload.updatedAt,
        version: payload.rsp.game_latest_version,
        filePath: payload.rsp.game_latest_file_path,
      };
    } catch {
      return undefined;
    }
  }

  private async findGameConfigJsonUrl(
    outputDir: string,
    version: string,
    filePath: string,
  ): Promise<string | undefined> {
    const historyDir = path.join(outputDir, 'api', 'launcher', 'game-config-json', 'history');
    let files: readonly string[];
    try {
      files = (await readdir(historyDir)).filter((f) => f.endsWith('.json') && f !== 'index.json').toSorted();
    } catch {
      return undefined;
    }
    const want = { version, file_path: filePath };
    for (const file of files) {
      try {
        const payload = (await Bun.file(path.join(historyDir, file)).json()) as {
          readonly req?: unknown;
          readonly rsp?: { readonly url?: unknown };
        };
        if (isDeepStrictEqual(payload.req, want) && typeof payload.rsp?.url === 'string') {
          return payload.rsp.url;
        }
      } catch {
        logger.warn(`Skipping unreadable game-config-json snapshot: ${file}`);
      }
    }
    return undefined;
  }

  private embeddedHistoryPath(outputDir: string, gen: GameConfigGeneration): string {
    if (!/^[\w][\w.-]*$/.test(gen.version)) {
      throw new Error(`unsafe game version for file name: ${gen.version}`);
    }
    return path.join(outputDir, 'api', 'launcher', EMBEDDED_JSON_CATEGORY, 'history', `${gen.version}.json`);
  }

  private async ensureGameManifest(
    api: LauncherApi,
    outputDir: string,
    rawOptions: RawOptions,
    gen: GameConfigGeneration,
  ): Promise<pkgSchemas.Manifest | undefined> {
    if (await Bun.file(this.embeddedHistoryPath(outputDir, gen)).exists()) {
      logger.info(`game-embedded-json already archived, skipping v${gen.version}`);
      return undefined;
    }
    let url = await this.findGameConfigJsonUrl(outputDir, gen.version, gen.filePath);
    if (url === undefined) {
      const req = { version: gen.version, file_path: gen.filePath };
      const rsp = await api.launcher.getGameConfigJson(req.version, req.file_path);
      const { wrote } = await saveSnapshot({ outputDir, category: 'game-config-json', req, rsp });
      logger.info(`Fetched game-config-json v${gen.version} (wrote=${wrote})`);
      url = rsp.url;
    } else {
      logger.info(`Reusing archived game-config-json v${gen.version}`);
    }
    const dl = await downloadRawFile(url, outputDir, rawOptions);
    logger.info(`Manifest raw v${gen.version} (wrote=${dl.isWrote})`);
    return pkgSchemas.ManifestSchema.parse(await Bun.file(dl.localPath).json());
  }

  private async ensureEmbeddedJson(
    outputDir: string,
    rawOptions: RawOptions,
    downloadCdn: launcherSchemas.DownloadCdn,
    gen: GameConfigGeneration,
    manifest: pkgSchemas.Manifest,
  ): Promise<void> {
    const entry = manifest.file.find((f) => f.path === RESOURCES_ASSETS_PATH);
    if (entry === undefined) {
      logger.warn(`resources.assets not listed in manifest, skipping (${gen.version})`);
      return;
    }
    const primaryUrl = `${downloadCdn.primary_cdn.replace(/\/+$/, '')}${manifest.source}${RESOURCES_ASSETS_PATH}`;
    const backupUrl = `${downloadCdn.back_up_cdn.replace(/\/+$/, '')}${manifest.source}${RESOURCES_ASSETS_PATH}`;
    const urls = primaryUrl === backupUrl ? [primaryUrl] : [primaryUrl, backupUrl];
    // resources.assets is fetched only for extraction and never stored under raw/.
    let data: Uint8Array | undefined;
    for (const url of urls) {
      try {
        data = await ky
          .get(url, {
            headers: { 'User-Agent': rawOptions.userAgent },
            timeout: rawOptions.timeout,
            retry: { limit: rawOptions.retryCount },
          })
          .bytes();
        break;
      } catch (error) {
        logger.warn(`game binary download failed, trying next (${url}):`, error);
      }
    }
    if (data === undefined) {
      logger.warn(`resources.assets not downloadable, skipping (${gen.version})`);
      return;
    }
    const embedded = extractEmbeddedJson(data);
    const { wrote } = await saveSnapshotWithFixedId({
      outputDir,
      category: EMBEDDED_JSON_CATEGORY,
      req: { version: gen.version, file_path: gen.filePath },
      rsp: embedded,
      id: gen.version,
      updatedAt: gen.updatedAt,
    });
    logger.info(`Archived game-embedded-json v${gen.version} (wrote=${wrote})`);
  }

  private async saveLatestYml(outputDir: string, raw: string, parsed: { version: string }, url: string): Promise<void> {
    const urlObj = new URL(url);
    urlObj.search = '';
    urlObj.hash = '';
    const localPath = path.join(outputDir, 'raw', urlObj.hostname, ...urlObj.pathname.split('/').filter(Boolean));
    if (!(await Bun.file(localPath).exists())) {
      await Bun.write(localPath, raw);
    }
    const { wrote } = await saveSnapshot({
      outputDir,
      category: 'latest-yml',
      req: {},
      rsp: parsed,
    });
    logger.info(`Fetched latest-yml v${parsed.version} (wrote=${wrote})`);
  }
}
