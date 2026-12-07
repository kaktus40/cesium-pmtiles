# cesium-pmtiles

[![CI — Build & Tests](https://github.com/kaktus40/cesium-pmtiles/actions/workflows/ci.yml/badge.svg)](https://github.com/kaktus40/cesium-pmtiles/actions/workflows/ci.yml)
[![Deploy Paris Demo to GitHub Pages](https://github.com/kaktus40/cesium-pmtiles/actions/workflows/pages.yml/badge.svg)](https://github.com/kaktus40/cesium-pmtiles/actions/workflows/pages.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![TypeScript](https://img.shields.io/badge/TypeScript-ES2022-3178C6?logo=typescript&logoColor=white)

Client TypeScript **zéro-backend** pour accéder directement depuis le navigateur à des archives **PMTiles v3** mono-fichier (`.pmtiles`) ou shardées (`<stem>.shards.json` + `*_pN.pmtiles`, jusqu'à 45–50 Go par shard) via des requêtes **HTTP `Range` (`206 Partial Content`)**, avec intégration **CesiumJS**.

---

## Démo Live — Paris 3D (100 % statique, zéro serveur)

> **[Ouvrir la démo interactive Paris 3D sur GitHub Pages →](https://kaktus40.github.io/cesium-pmtiles/)**

Chargée directement depuis des fichiers statiques via HTTP `Range` (`206`) :
- **Terrain 3D** (`terrain_25m_z13.pmtiles`, `quantized-mesh-1.0`)
- **Imagerie aérienne** (`imagery_25m_z13.shards.json`, 2 shards WebP)
- **Bâtiments 3D Tiles 1.1** (`buildings_3dtiles.shards.json`, 4 shards `.glb` + sous-tilesets)

---

## Comment ça fonctionne ?

```mermaid
flowchart LR
  C["CesiumJS<br/>(Terrain / Imagerie / 3D Tiles)"] --> SW["Service Worker (Mode A)<br/>ou Providers directs (Mode B)"]
  SW -->|"1) Index Hilbert + x % N<br/>2) Range: bytes=start-end"| S["Serveur Statique<br/>(GitHub Pages, S3/R2, Apache, Nginx)"]
  S -->|"HTTP 206 Partial Content<br/>(quelques Ko par tuile)"| SW
  SW -->|"Décompression Gzip native<br/>(DecompressionStream)"| C
```

Compatible avec les archives produites par `cesium-export --to-pmtiles` :
- **Terrain 3D** (`quantized-mesh-1.0` : `layer.json` + `{z}/{x}/{y}.terrain`)
- **Imagerie** (`webp`, `png`, `jpeg`)
- **OGC 3D Tiles 1.1** (`tileset.json` + `{z}/{x}/{y}.glb` + `sub/*.json` via `meta_sqlite` ou fichiers statiques)
- **Tuiles Vectorielles** (`mvt`)

---

## Documentation

- **[Guide Utilisateur](docs/USER_GUIDE.md)** : lancer la démo Paris (terrain + imagerie + 3D Tiles 1.1), utiliser ses propres archives, déployer sur GitHub Pages ou sur un hébergement statique (Apache/o2switch, Nginx, S3/R2).
- **[Guide Développeur (Pas-à-pas)](docs/DEVELOPER_GUIDE.md)** : comprendre le fonctionnement interne (HTTP `Range`, `BigInt`, courbe de Hilbert, sharding, Service Worker vs Mode B, `meta_sqlite`), compiler les `.js` / `.d.ts` et exécuter les tests.

---

## Démarrage rapide (Démo Paris incluse)

Le dépôt inclut un jeu d'exemple complet sur Paris dans `examples/pmtiles_demo/` (277 Mo : terrain `quantized-mesh`, imagerie WebP shardée et bâtiments 3D Tiles 1.1 shardés) :

```bash
npm install
npm run typecheck
npm run build
npm test
node examples/cesium-demo/serve-demo.mjs
```

Ouvrez ensuite `http://127.0.0.1:8080/` dans votre navigateur : la caméra se cadre automatiquement en 3D sur Paris.

Pour pointer vers un autre dossier d'archives :

```bash
node examples/cesium-demo/serve-demo.mjs --data-dir /chemin/vers/vos/archives
```

---

## Build, Artefacts JS / `.d.ts` & GitHub Pages

- **Build local (`npm run build`)** : génère dans `dist/` les modules ESM (`.js`), les définitions TypeScript (`.d.ts`) et le Service Worker autonome (`dist/pmtiles-sw.js`).
- **CI GitHub Actions (`.github/workflows/ci.yml`)** : à chaque `push` ou `pull_request` sur `main`, exécute `typecheck`, `test`, `build`, vérifie la présence des `.js` et `.d.ts`, puis publie `dist/` en artefact téléchargeable (`cesium-pmtiles-dist`).
- **GitHub Pages (`.github/workflows/pages.yml`)** : déploie automatiquement la démo Paris (avec `pmtiles-sw.js`, `dist/` et `examples/pmtiles_demo/`). Activez **Settings → Pages → Source: GitHub Actions** dans votre dépôt.

---

## Intégration dans votre application CesiumJS

### Mode A — Service Worker *(Recommandé, zéro modification CesiumJS)*

Placez `pmtiles-sw.js` au même niveau que votre `index.html` (ou configurez `Service-Worker-Allowed: /`) :

```ts
const reg = await navigator.serviceWorker.register('./pmtiles-sw.js', {
  scope: './',
  updateViaCache: 'none',
});
await navigator.serviceWorker.ready;

const sw = navigator.serviceWorker.controller || reg.active;
sw.postMessage({
  type: 'PMTILES_CONFIGURE',
  prefix: '/__pmtiles__/',
  datasets: {
    terrain: { url: './data/terrain_25m_z13.pmtiles', tileFormat: 'terrain', yScheme: 'tms' },
    ortho: { url: './data/imagery_25m_z13.shards.json', tileFormat: 'webp', yScheme: 'tms' },
    buildings: { url: './data/buildings_3dtiles.shards.json', tileFormat: 'glb', yScheme: 'xyz' },
  },
});

const viewer = new Cesium.Viewer('cesiumContainer', {
  terrainProvider: await Cesium.CesiumTerrainProvider.fromUrl('/__pmtiles__/terrain/'),
});

viewer.imageryLayers.addImageryProvider(
  new Cesium.UrlTemplateImageryProvider({ url: '/__pmtiles__/ortho/{z}/{x}/{y}.webp', maximumLevel: 13 }),
);

const tileset = await Cesium.Cesium3DTileset.fromUrl('/__pmtiles__/buildings/tileset.json');
viewer.scene.primitives.add(tileset);
```

### Mode B — Providers directs *(Sans Service Worker)*

```ts
import * as Cesium from 'cesium';
import {
  ShardedPMTilesSource,
  PMTilesTerrainProvider,
  PMTilesImageryProvider,
  installPMTilesResourceHook,
} from 'cesium-pmtiles';

const terrainSource = new ShardedPMTilesSource({
  url: './data/terrain_25m_z13.pmtiles',
  tileFormat: 'terrain',
  yScheme: 'tms',
});
const orthoSource = new ShardedPMTilesSource({
  url: './data/imagery_25m_z13.shards.json',
  tileFormat: 'webp',
  yScheme: 'tms',
});
const buildingsSource = new ShardedPMTilesSource({
  url: './data/buildings_3dtiles.shards.json',
  tileFormat: 'glb',
  yScheme: 'xyz',
});

installPMTilesResourceHook(Cesium.Resource, new Map([['buildings', buildingsSource]]));

const viewer = new Cesium.Viewer('cesiumContainer', {
  terrainProvider: new PMTilesTerrainProvider({ source: terrainSource, cesium: Cesium }),
});
viewer.imageryLayers.addImageryProvider(
  new PMTilesImageryProvider({ source: orthoSource, cesium: Cesium, maximumLevel: 13 }),
);
const tileset = await Cesium.Cesium3DTileset.fromUrl('pmtiles://buildings/tileset.json');
viewer.scene.primitives.add(tileset);
```

---

## Structure du dépôt

```text
├── src/
│   ├── core/               # Cœur pur PMTiles v3 & Sharding (sans DOM)
│   ├── sw/pmtiles-sw.ts    # Service Worker (Mode A, compilé en IIFE dans dist/pmtiles-sw.js)
│   └── cesium/             # Providers directs & hook pmtiles:// (Mode B)
├── examples/
│   ├── cesium-demo/        # Démo web + serveur local HTTP Range (206)
│   └── pmtiles_demo/       # Jeu d'exemple Paris (Terrain + Imagerie + 3D Tiles 1.1)
├── deploy/                 # Exemples Apache (.htaccess) et Nginx (nginx.conf)
├── docs/                   # Guide Utilisateur & Guide Développeur
├── .github/workflows/      # CI (JS + .d.ts) & Déploiement GitHub Pages
└── tests/                  # Tests unitaires & d'intégration HTTP Range (Vitest)
```

---

## Licence

[MIT](LICENSE) — Projet communautaire indépendant, non affilié à Cesium GS / Bentley.
