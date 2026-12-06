import YAML from 'yaml';
import type { BaseApiClient } from './client.js';
import { pkg as pkgSchemas } from './schemas/index.js';

export class PkgEndpoints {
  public constructor(private readonly client: BaseApiClient) {}

  public async fetchLatestYml(): Promise<{
    readonly raw: string;
    readonly parsed: pkgSchemas.LatestYml;
    readonly url: string;
  }> {
    const rand = Math.random().toString(36).slice(2, 10);
    const url = `${this.client.config.api.base.pkg}/install_pkg/game_launcher/AZUPRO_JP/latest.yml?noCache=${rand}`;
    const raw = await this.client.raw.get(url).text();
    const parsed = pkgSchemas.LatestYmlSchema.parse(YAML.parse(raw));
    return { raw, parsed, url };
  }

  public async fetchManifest(manifestUrl: string, nocache: number): Promise<pkgSchemas.Manifest> {
    const separator = manifestUrl.includes('?') ? '&' : '?';
    const url = `${manifestUrl}${separator}nocache=${nocache}`;
    const json: unknown = await this.client.downloader.get(url).json();
    return pkgSchemas.ManifestSchema.parse(json);
  }
}
