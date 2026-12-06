import type { Config } from '../config.js';
import { BaseApiClient, type BaseApiClientOptions } from './client.js';
import { LauncherEndpoints } from './launcher.js';
import { PkgEndpoints } from './pkg.js';
import { VersionEndpoints } from './version.js';

export type LauncherApiOptions = BaseApiClientOptions;

export class LauncherApi {
  public readonly launcher: LauncherEndpoints;
  public readonly pkg: PkgEndpoints;
  public readonly version: VersionEndpoints;

  public constructor(config: Config, options: LauncherApiOptions) {
    const client = new BaseApiClient(config, options);
    this.launcher = new LauncherEndpoints(client);
    this.pkg = new PkgEndpoints(client);
    this.version = new VersionEndpoints(client);
  }
}

export * from './schemas/index.js';
