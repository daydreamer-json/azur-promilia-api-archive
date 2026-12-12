<h1 align="center">azur-promilia-api-archive</h1>

This repository monitors and records changes to Azur Promilia (JP) API responses.

Updates are archived via GitHub Actions.
API outputs are stored in the [`output`](https://github.com/daydreamer-json/azur-promilia-api-archive/tree/archive/output) directory in [`archive`](https://github.com/daydreamer-json/azur-promilia-api-archive/tree/archive) branch.

This `main` branch only manages the scripts used for archiving.

## Contents of the Archive

The following APIs are currently being monitored:

- Launcher API
  - `GET /api/launcher/advanced/config`
  - `GET /api/launcher/base/config`
  - `GET /api/launcher/game/config`
  - `GET /api/launcher/operations/resource`
  - `GET /api/launcher/social/media/resource`
  - `GET /api/launcher/installation/config`
  - `GET /api/launcher/advanced/game/download/cdn`
  - `GET /api/launcher/game/config/json`
  - `GET /install_pkg/game_launcher/AZUPRO_JP/latest.yml`
- Game "Version" API
  - `POST /version/client/v1_0/patch`
  - `POST /version/client/v1_0/getcdn`
  - `POST /version/client/v1_0/announce`
  - `POST /version/client/v1_0/predownloadconf`
- Raw
  - Game file manifest (`zip_online_config_json/*.json`)
  - Launcher images referenced from `operations-resource` / `base-config` / `installation-config` history
  - Announcement HTML (`project-3/announcement/prod/*/index.html`) and images referenced from it
  - YooAsset manifests (`.hash` + `.bytes` + `.version`, parsed `.bytes.json.zst`)
- Derived
  - Bootstrap JSON (`api/launcher/game-embedded-json/`, one file per game version: `history/<version>.json`)

- `latest.json` holds the current `{ req, rsp, updatedAt }`.
- `history/index.json` holds only `{ id, updatedAt, file, hash }` metadata.
- `history/<id>.json` holds each changed snapshot. Fetch on demand from frontend.
- `raw/` holds byte-identical downloads.

## Usage (for developer/contributor)

```sh
bun install
bun src/main.ts archive --output-dir output
```

```sh
bun run typecheck
bun run lint
bun run fmt
bun run fmt:output
```

## Cloning the Repository

When cloning for development, limit to a single branch to reduce download time:

```sh
git clone -b main --single-branch https://github.com/daydreamer-json/azur-promilia-api-archive.git
```

To download the archived artifacts themselves:

```sh
git clone -b archive --single-branch --depth 1 https://github.com/daydreamer-json/azur-promilia-api-archive.git
```

## Disclaimer

This project is not affiliated with Manjuu / Yostar and was created solely for **private use, educational, and research purposes.**

The author assumes no responsibility for any consequences arising from the use of this project. **USE AT YOUR OWN RISK.**
