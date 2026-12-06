import type { BaseApiClient } from './client.js';
import { envelope as envelopeSchemas, launcher as launcherSchemas } from './schemas/index.js';

export class LauncherEndpoints {
  public constructor(private readonly client: BaseApiClient) {}

  public getAdvancedConfig(): Promise<launcherSchemas.AdvancedConfig> {
    return this.client.getEnvelope('/api/launcher/advanced/config', launcherSchemas.AdvancedConfigSchema);
  }

  public getBaseConfig(): Promise<launcherSchemas.BaseConfig> {
    return this.client.getEnvelope('/api/launcher/base/config', launcherSchemas.BaseConfigSchema);
  }

  public getGameConfig(): Promise<launcherSchemas.GameConfig> {
    return this.client.getEnvelope('/api/launcher/game/config', launcherSchemas.GameConfigSchema);
  }

  public getOperationsResource(): Promise<launcherSchemas.OperationsResource> {
    return this.client.getEnvelope('/api/launcher/operations/resource', launcherSchemas.OperationsResourceSchema);
  }

  public getSocialMediaResource(): Promise<launcherSchemas.SocialMediaResource> {
    return this.client.getEnvelope('/api/launcher/social/media/resource', launcherSchemas.SocialMediaResourceSchema);
  }

  public getInstallationConfig(): Promise<launcherSchemas.InstallationConfig> {
    return this.client.getEnvelope('/api/launcher/installation/config', launcherSchemas.InstallationConfigSchema);
  }

  public getDownloadCdn(): Promise<launcherSchemas.DownloadCdn> {
    return this.client.getEnvelope('/api/launcher/advanced/game/download/cdn', launcherSchemas.DownloadCdnSchema);
  }

  public async getGameConfigJson(version: string, filePath: string): Promise<launcherSchemas.GameConfigJson> {
    const url = `${this.client.config.api.base.launcher}/api/launcher/game/config/json`;
    const json: unknown = await this.client.api
      .get(url, {
        searchParams: { version, file_path: filePath },
        headers: { Authorization: this.client.authHeader() },
      })
      .json();
    const envelope = envelopeSchemas.envelopeSchema(launcherSchemas.GameConfigJsonSchema).parse(json);
    if (envelope.code !== 200) {
      throw new Error(`API responded with non-200 code: game/config/json -> ${envelope.code}`);
    }
    return envelope.data;
  }
}
