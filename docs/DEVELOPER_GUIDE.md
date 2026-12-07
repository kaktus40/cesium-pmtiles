# Guide Développeur (Pas-à-pas) — `cesium-pmtiles`

Ce guide explique **simplement** comment fonctionne le projet, à quoi sert chaque fichier, et comment le modifier ou le tester, même si vous découvrez TypeScript, PMTiles ou CesiumJS.

---

## 1. Le principe de base : comment lire 45 Go sans tout télécharger ?

Une archive `.pmtiles` ressemble à un grand livre avec un **sommaire au début** :
1. Le navigateur demande uniquement les **16 384 premiers octets** (`Range: bytes=0-16383`) au serveur.
2. Ces 16 Kio contiennent l'**en-tête** (127 octets) et souvent tout le **répertoire racine** (`root_dir`).
3. Pour trouver une tuile `(z, x, y)`, le code calcule son identifiant sur une **courbe de Hilbert** (`zxyToTileId`), cherche son emplacement exact `(offset, longueur)` dans l'index, puis demande **uniquement ces quelques kilo-octets** via `Range: bytes=start-end`.
4. Si l'archive est découpée en plusieurs fichiers (**shards**, ex. `*_p0.pmtiles` .. `*_p3.pmtiles` via `<nom>.shards.json`), la tuile est routée par un simple modulo sur la colonne : `shardIndex = x % shard_count`.

```text
Navigateur (CesiumJS)
   │  demande /__pmtiles__/rgealti/10/1338/390.terrain
   ▼
Service Worker (dist/pmtiles-sw.js)
   │  1) Calcule shard = 1338 % 4 = 2
   │  2) Calcule tileId = zxyToTileId(10, 1338, 390)
   │  3) Lit l'index (en cache) -> [offset, length]
   │  4) Fait fetch(url, { headers: { Range: "bytes=..." } })
   ▼
Serveur Statique (Apache / Nginx / S3 / Node)
   │  Renvoie HTTP 206 Partial Content (quelques Ko seulement)
   ▼
Service Worker
   │  Décompresse si gzip (0x1f 0x8b) et renvoie à CesiumJS
```

---

## 2. Organisation du code source (`src/`)

### Couche 1 : Le cœur pur (`src/core/`) — *aucune dépendance au DOM ou à CesiumJS*

| Fichier | Rôle en une phrase |
| :--- | :--- |
| [types.ts](../src/core/types.ts) | Définit les types TypeScript (en-tête PMTiles, manifeste `.shards.json`, configuration d'un dataset). |
| [varint.ts](../src/core/varint.ts) | Lit les entiers compressés (LEB128) en `BigInt` 64 bits (indispensable au-delà de 4 Go). |
| [hilbert.ts](../src/core/hilbert.ts) | Convertit `(z, x, y)` en `tile_id` (`BigInt`) et gère le retournement vertical TMS ↔ XYZ (`flipY`). |
| [gzip.ts](../src/core/gzip.ts) | Détecte les octets `0x1f 0x8b` et décompresse via l'API native `DecompressionStream('gzip')`. |
| [range-fetcher.ts](../src/core/range-fetcher.ts) | Envoie les requêtes HTTP `Range`, fusionne les requêtes identiques simultanées (*in-flight coalescing*), retente sur `429`/`503` et **annule immédiatement** (`AbortController`) si le serveur renvoie `200 OK` sur un fichier `> 10 Mio`. |
| [archive.ts](../src/core/archive.ts) | Lit une archive `.pmtiles` unique (header 16 Kio, décodage `root_dir`/`leaf_dirs`, cache LRU de 256 `leaf_dirs`, invalidation si `ETag` change / `412`). |
| [subtileset-resolver.ts](../src/core/subtileset-resolver.ts) | Résout les sous-tilesets `sub/*.json` des 3D Tiles 1.1 via **3 sources** : métadonnées inline, SQLite HTTP Range (`meta_sqlite` + `createSqlJsHttpvfsAdapter`), ou fichiers statiques `sub/*.json`. |
| [sharded-source.ts](../src/core/sharded-source.ts) | Point d'entrée principal : charge un `.pmtiles` ou un `.shards.json`, route vers le bon shard et gère `yScheme` (`'tms'` vs `'xyz'`). |

### Couche 2 : L'intégration CesiumJS (`src/sw/` et `src/cesium/`)

- **Mode A — Service Worker ([pmtiles-sw.ts](../src/sw/pmtiles-sw.ts))** *(Recommandé)* :
  Intercepte `/__pmtiles__/<alias>/...` et répond avec des réponses HTTP standard (`200` ou `404` si la tuile est absente). Compilé en fichier autonome **IIFE** (`dist/pmtiles-sw.js`) pour fonctionner dans tous les navigateurs (y compris Firefox).
- **Mode B — Providers directs (`src/cesium/`)** *(Si Service Worker bloqué, ex. HTTP non-HTTPS ou navigation privée)* :
  - [imagery-provider.ts](../src/cesium/imagery-provider.ts) : `PMTilesImageryProvider` (`createImageBitmap`).
  - [terrain-provider.ts](../src/cesium/terrain-provider.ts) : `PMTilesTerrainProvider`.
  - [resource-hook.ts](../src/cesium/resource-hook.ts) : `installPMTilesResourceHook` pour les URLs `pmtiles://<alias>/...`.

---

## 3. Commandes de développement

```bash
# 1. Vérifier les types TypeScript sans générer de fichiers
npm run typecheck

# 2. Compiler la bibliothèque + le Service Worker dans dist/
npm run build

# 3. Lancer tous les tests unitaires et d'intégration
npm test

# 4. Lancer les tests en mode watch (relance automatique à chaque sauvegarde)
npm run test:watch
```

### Fichiers générés (`dist/`) & CI GitHub Actions
`npm run build` (via `tsup`) génère :
- `dist/index.js` + `dist/index.d.ts` (API complète)
- `dist/core/index.js` + `dist/core/index.d.ts` (cœur sans DOM)
- `dist/cesium/index.js` + `dist/cesium/index.d.ts` (providers directs)
- `dist/pmtiles-sw.js` (Service Worker autonome en IIFE)

Le workflow [ci.yml](../.github/workflows/ci.yml) exécute automatiquement ces vérifications et publie `dist/` en artefact (`cesium-pmtiles-dist`) sur GitHub Actions.

---

## 4. Pièges courants déjà gérés (à connaître avant de modifier le code)

1. **Pourquoi `BigInt` partout ?**  
   En JavaScript, les opérations bit-à-bit (`<<`, `&`, `|`) tronquent les nombres à **32 bits** (4 Go max). Or un shard peut faire 45 Go et `zxyToTileId` dépasse `2^32` dès le zoom 16. Tous les offsets et `tileId` restent donc en `bigint`, et ne sont convertis en `Number` qu'au moment de construire l'en-tête `Range: bytes=${start}-${end}`.
2. **Pourquoi le Service Worker décompresse-t-il lui-même les `.terrain` / `.glb` gzippés ?**  
   Une `Response` créée en JavaScript dans un Service Worker avec `Content-Encoding: gzip` n'est **pas** décompressée automatiquement par le navigateur. Le Service Worker appelle donc `decompressGzip()` avant de renvoyer le buffer à CesiumJS.
3. **Pourquoi `Service-Worker-Allowed: /` et un format IIFE ?**  
   Le script étant servi sous `/dist/pmtiles-sw.js` mais contrôlant la racine `/`, le serveur doit envoyer `Service-Worker-Allowed: /`. De plus, compiler le Service Worker en **IIFE** (et non ESM) garantit la compatibilité avec Firefox sans `type: 'module'`.
4. **Convention `TMS` vs `XYZ`**  
   Les tuiles terrain `quantized-mesh-1.0` générées par `cesium-export` sont en convention **TMS** (`y = 0` au sud), tandis que l'imagerie web et les URLs standard sont en **XYZ** (`y = 0` au nord). Vérifiez toujours `yScheme` et `requestYScheme` si vos tuiles semblent inversées verticalement.
5. **BLOBs `meta_sqlite`**  
   `cesium-export` compresse en Gzip les entrées `data` dans la table `subtilesets (uri TEXT PRIMARY KEY, data BLOB)` du fichier `*_meta.sqlite`. `SubtilesetResolver` le détecte (`0x1f 0x8b`) et décompresse automatiquement.
