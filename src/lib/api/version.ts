import { z } from 'zod';
import type { BaseApiClient } from './client.js';
import { version as versionSchemas } from './schemas/index.js';

// shortcut: channel/subChannel/announceServerId stay provisional config values
// (observed client traffic sends channel "alpha_debug"); zoneId/buildPipe/jobName/gameVersion
// auto-resolve from game-embedded-json when archived (see Archiver.resolveVersionApi).
export class VersionEndpoints {
  public constructor(private readonly client: BaseApiClient) {}

  private gameStartBody(): Record<string, unknown> {
    const v = this.client.config.version;
    return {
      zoneId: v.zoneId,
      buildPipe: v.buildPipe,
      channel: v.channel,
      jobName: v.jobName,
      version: v.gameVersion,
    };
  }

  public async postPatch(): Promise<{
    readonly body: Record<string, unknown>;
    readonly rsp: versionSchemas.PatchEnvelope;
  }> {
    const body = this.gameStartBody();
    const rsp = await this.client.postVersion('/version/client/v1_0/patch', body, versionSchemas.PatchDataSchema);
    return { body, rsp };
  }

  public async postGetCdn(): Promise<{
    readonly body: Record<string, unknown>;
    readonly rsp: versionSchemas.GetCdnEnvelope;
  }> {
    const body = this.gameStartBody();
    const rsp = await this.client.postVersion('/version/client/v1_0/getcdn', body, versionSchemas.GetCdnDataSchema);
    return { body, rsp };
  }

  public async postPredownloadConf(): Promise<{
    readonly body: Record<string, unknown>;
    readonly rsp: versionSchemas.PredownloadConfEnvelope;
  }> {
    const body = this.gameStartBody();
    const rsp = await this.client.postVersion('/version/client/v1_0/predownloadconf', body, z.unknown());
    return { body, rsp };
  }

  public async postAnnounce(): Promise<{
    readonly body: Record<string, unknown>;
    readonly rsp: versionSchemas.AnnounceEnvelope;
  }> {
    const v = this.client.config.version;
    const body = {
      zoneId: v.zoneId,
      serverId: v.announceServerId,
      channel: v.channel,
      buildPipe: v.buildPipe,
      subChannel: v.subChannel,
    };
    const rsp = await this.client.postVersion('/version/client/v1_0/announce', body, versionSchemas.AnnounceDataSchema);
    return { body, rsp };
  }
}
