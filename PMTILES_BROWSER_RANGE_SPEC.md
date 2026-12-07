# Spécifications Techniques — Accès Navigateur aux Archives PMTiles v3 (Mono-fichier & Shardées) via HTTP Range

**Version :** 1.0  
**Cible :** Nouveau projet autonome (TypeScript, Zéro-Backend dynamique, compatible CesiumJS & clients cartographiques Web)  
**Compatibilité amont :** Archives générées par `cesium-export --to-pmtiles` (mono-archive `.pmtiles` et multi-shards `<stem>.shards.json` + `*_pN.pmtiles`)

---

## 1. Objectif & Périmètre

Permettre à un navigateur web d'accéder directement à des pyramides **Terrain (`quantized-mesh-1.0`)**, **Imagerie (`webp` / `png` / `jpeg`)**, **OGC 3D Tiles 1.1 (`.glb`)** et **Tuiles Vectorielles (`mvt`)** stockées dans des archives **PMTiles v3** hébergées sur un serveur de fichiers statiques (Apache, Nginx, Caddy, S3, Cloudflare R2, hébergement mutualisé type o2switch), **sans aucun backend applicatif (PHP, Node.js, Python)**, uniquement via des requêtes **HTTP `Range` (`206 Partial Content`)**.

### Cas d'usage couverts
1. **Mono-archive** : un fichier `dataset.pmtiles` (de quelques Mo à plusieurs dizaines de Go).
2. **Multi-shards** : un manifeste `dataset.shards.json` pointant vers `N` archives `dataset_p0.pmtiles .. dataset_p{N-1}.pmtiles` (contournement des limites d'inodes et de taille de fichier à 45–50 Go).
3. **Intégration CesiumJS transparente** :
   - Relief 3D : `CesiumTerrainProvider` (`layer.json` + `{z}/{x}/{y}.terrain`).
   - Imagerie : `ImageryProvider` (`{z}/{x}/{y}.webp|png|jpg`).
   - 3D Tiles 1.1 : `Cesium3DTileset` (`tileset.json` + `{z}/{x}/{y}.glb`, et optionnellement sous-tilesets `sub/*.json`).

---

## 2. Prérequis Serveur HTTP Statique & Contraintes Navigateur

### 2.1 En-têtes HTTP obligatoires côté serveur
Le serveur hébergeant les `.pmtiles` et `.shards.json` **doit** supporter :
- `Accept-Ranges: bytes` et réponses `206 Partial Content` avec `Content-Range: bytes <start>-<end>/<total>`.
- `ETag` et/ou `Last-Modified` stables (indispensable pour détecter un remplacement d'archive et éviter la corruption d'index entre `root_dir` et `leaf_dirs` en cache).
- **CORS** (si hébergé sur un autre domaine/port que l'application CesiumJS) :
  ```http
  Access-Control-Allow-Origin: *
  Access-Control-Allow-Methods: GET, HEAD, OPTIONS
  Access-Control-Allow-Headers: Range, If-None-Match, If-Modified-Since
  Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges, ETag
  ```

### 2.2 Contraintes critiques côté navigateur
1. **Arithmétique 64-bit (`BigInt`) obligatoire** : les shards peuvent atteindre `45 Go` (`> 2^32` octets) et `tile_id` sur la courbe de Hilbert dépasse `2^32` dès `z >= 16`. Tous les offsets, longueurs cumulées et `tile_id` doivent être manipulés en `BigInt` (conversion en `Number` uniquement pour `Range: bytes=${start}-${end}`, sûr jusqu'à `Number.MAX_SAFE_INTEGER = 9 Po`).
2. **Protection contre les serveurs ignorant `Range`** : si un serveur renvoie `200 OK` au lieu de `206 Partial Content` sur une archive `> 10 Mo`, la requête doit être immédiatement annulée via `AbortController` avec une erreur explicite (ne jamais télécharger 45 Go en mémoire).
3. **Décompression native** : utiliser l'API navigateur `DecompressionStream('gzip')` (Chrome 80+, Firefox 113+, Safari 16.4+) avec possibilité de brancher un décompresseur JS/WASM léger en fallback si nécessaire.

---

## 3. Format & Algorithmes PMTiles v3 / Sharding à implémenter

### 3.1 En-tête binaire PMTiles v3 (127 octets, Little-Endian, offset `0`)
| Octets | Type | Champ | Description |
| :--- | :--- | :--- | :--- |
| `0..7` | `char[7]` | Magic | `"PMTiles"` |
| `7` | `u8` | `spec_version` | Doit valoir `3` |
| `8..16` | `u64` | `root_dir_offset` | Typiquement `127` |
| `16..24` | `u64` | `root_dir_bytes` | Taille du répertoire racine |
| `24..32` | `u64` | `json_metadata_offset` | Offset du bloc JSON metadata |
| `32..40` | `u64` | `json_metadata_bytes` | Taille du bloc JSON metadata |
| `40..48` | `u64` | `leaf_dirs_offset` | Offset de la zone des leaf directories |
| `48..56` | `u64` | `leaf_dirs_bytes` | Taille de la zone des leaf directories |
| `56..64` | `u64` | `tile_data_offset` | Offset de début des données de tuiles |
| `64..72` | `u64` | `tile_data_bytes` | Taille totale des données de tuiles |
| `97` | `u8` | `internal_compression` | `1` = Aucune, `2` = Gzip |
| `98` | `u8` | `tile_compression` | `1` = Aucune, `2` = Gzip |
| `99` | `u8` | `tile_type` | `0` = Custom (`.terrain`/`.glb`), `1` = MVT, `2` = PNG, `3` = JPEG, `4` = WebP |

### 3.2 Optimisation du premier appel (`Header + Root Dir` en 1 seul Range)
Au premier accès à un shard :
- Émettre **une seule** requête `Range: bytes=0-16383` (16 KiB).
- Vérifier le magic `"PMTiles"` et `spec_version === 3`.
- Extraire le header (`0..127`).
- Si `root_dir_offset + root_dir_bytes <= 16384`, décoder `root_dir` directement depuis ce même tampon sans second aller-retour réseau (et idem pour `json_metadata` s'il tient dans ces 16 KiB). Sinon, émettre un `Range` complémentaire exact.

### 3.3 Courbe de Hilbert `(z, x, y) -> tile_id` (`BigInt`)
```ts
export function zxyToTileId(z: number, x: number, y: number): bigint {
  if (z === 0) return 0n;
  const zb = BigInt(z);
  const acc = ((1n << (2n * zb)) - 1n) / 3n;
  const n = 1n << zb;
  let tx = BigInt(x);
  let ty = BigInt(y);
  let d = 0n;
  let s = n >> 1n;
  while (s > 0n) {
    const rx = (tx & s) > 0n ? 1n : 0n;
    const ry = (ty & s) > 0n ? 1n : 0n;
    d += s * s * ((3n * rx) ^ ry);
    if (ry === 0n) {
      if (rx === 1n) {
        tx = n - 1n - tx;
        ty = n - 1n - ty;
      }
      const tmp = tx;
      tx = ty;
      ty = tmp;
    }
    s >>= 1n;
  }
  return acc + d;
}
```

### 3.4 Décodage des répertoires (LEB128 Varints) & Recherche binaire
1. Décompresser `root_dir` (ou `leaf_dir`) si `internal_compression === 2` (Gzip).
2. Lire `n = readVarint(buf)` (nombre d'entrées).
3. Lire séquentiellement 4 tableaux de longueur `n` :
   - `tileId[i]` : delta-encodé à partir de `0n` (`prev + readVarint()`).
   - `runLength[i]` : `readVarintNumber()`.
   - `length[i]` : `readVarintNumber()`.
   - `offset[i]` : si `val === 0n && i > 0`, `offset[i] = offset[i - 1] + BigInt(length[i - 1])`; sinon `offset[i] = val - 1n`.
4. Recherche binaire sur `tileId` pour trouver l'entrée `e` telle que `e.tileId <= targetId` maximale :
   - Si `e.runLength > 0` : vérifier `targetId < e.tileId + BigInt(e.runLength)`. Si vrai, la tuile se trouve à `[tile_data_offset + e.offset, tile_data_offset + e.offset + BigInt(e.length) - 1n]`.
   - Si `e.runLength === 0` : `e` pointe vers un `leaf_dir` à `[leaf_dirs_offset + e.offset, leaf_dirs_offset + e.offset + BigInt(e.length) - 1n]`. Télécharger, décompresser, décoder et relancer la recherche binaire.

### 3.5 Routage Multi-Shards (`<stem>.shards.json`)
Format produit par `cesium-export` :
```json
{
  "version": 1,
  "dataset": "rgealti_1m",
  "format": "pmtiles_v3",
  "strategy": "tile_column_modulo",
  "shard_count": 4,
  "metadata_shard": 0,
  "meta_sqlite": "batiments_meta.sqlite",
  "shards": [
    { "index": 0, "id": "rgealti_1m_p0", "file": "rgealti_1m_p0.pmtiles", "tiles": 23858938 }
  ]
}
```
Règles de routage :
- **Résolution des chemins** : résoudre `shard.file` relativement au répertoire contenant `<stem>.shards.json`.
- **Métadonnées (`layer.json`, `tileset.json`, `tilemapresource.xml`)** : lire le bloc `json_metadata` de `shards[metadata_shard]`, décompresser si `internal_compression === 2`, parser le JSON et retourner la clé demandée (ou la valeur brute selon le format stocké).
- **Tuile `(z, x, y)`** :
  ```ts
  const shardIdx = ((x % shardCount) + shardCount) % shardCount;
  ```
- **Gestion de `meta_sqlite` (3D Tiles 1.1 volumineux)** : si `meta_sqlite` est présent (cas où des milliers de `sub/*.json` dépasseraient la limite JSON metadata), prévoir un adaptateur optionnel en lecture HTTP Range sur SQLite (type `sql.js-httpvfs` ou endpoint statique pré-extrait `sub/*.json`) pour résoudre `subtilesets` (`uri -> data`).

---

## 4. Architecture Logicielle Cible

Le nouveau projet doit être structuré en **deux couches complémentaires** partageant un même cœur TypeScript pur :

### 4.1 Couche 1 — Cœur `PMTilesRangeClient` (Zéro dépendance DOM)
Utilisable en ES Module dans le navigateur, dans un Web Worker ou un Service Worker.

```text
src/
├── core/
│   ├── types.ts            # PMTilesHeader, DirEntry, ShardsManifest, TileResponse
│   ├── varint.ts           # Décodage LEB128 64-bit BigInt
│   ├── hilbert.ts          # zxyToTileId(z, x, y) -> bigint
│   ├── gzip.ts             # DecompressionStream('gzip') + détection magic 0x1f 0x8b
│   ├── range-fetcher.ts    # fetch Range + AbortController si 200 OK sur gros fichier + retry 429/503 + déduplication in-flight
│   ├── archive.ts          # PMTilesArchive (header 16 KiB, cache root/leaf LRU, getTile, getMetadata)
│   └── sharded-source.ts   # ShardedPMTilesSource (charge .shards.json ou .pmtiles unique, route par x % N)
```

### 4.2 Couche 2 — Intégration CesiumJS (2 modes au choix)

#### Mode A — Service Worker (`src/sw/pmtiles-sw.ts`) *(Recommandé pour zéro modification du code CesiumJS)*
- Monte une route virtuelle configurable, ex. `/__pmtiles__/<datasetAlias>/...`.
- Les URLs passées à CesiumJS restent standards :
  - `Cesium.CesiumTerrainProvider.fromUrl('/__pmtiles__/rgealti/')`
  - `new Cesium.UrlTemplateImageryProvider({ url: '/__pmtiles__/ortho/{z}/{x}/{y}.webp' })`
  - `Cesium.Cesium3DTileset.fromUrl('/__pmtiles__/batiments/tileset.json')`
- Le Service Worker :
  1. Intercepte `FetchEvent`.
  2. Parse `<datasetAlias>` et la ressource (`layer.json`, `tileset.json`, `sub/*.json`, `{z}/{x}/{y}.(terrain|webp|png|jpg|glb|pbf)`).
  3. Interroge `ShardedPMTilesSource` via HTTP `Range` sur le CDN / serveur statique.
  4. Construit la `Response` HTTP :
     - `404 Not Found` si tuile absente (comportement attendu par CesiumJS pour les tuiles vides/océan).
     - `Content-Type` adapté (`application/vnd.quantized-mesh`, `image/webp`, `model/gltf-binary`, `application/json`).
     - Détection des octets `0x1f 0x8b` sur `.terrain` et `.glb` : ajout de `Content-Encoding: gzip` (ou décompression à la volée si le client ne négocie pas gzip).

#### Mode B — Providers CesiumJS directs (`src/cesium/`) *(Sans Service Worker, ex. contexte HTTP non-HTTPS ou iframe sandboxée)*
- `PMTilesTerrainProvider` : implémente l'interface `Cesium.TerrainProvider` (`requestTileGeometry(x, y, level)` -> `QuantizedMeshTerrainData`) directement au-dessus de `ShardedPMTilesSource`, en décompressant au vol si `0x1f 0x8b`.
- `PMTilesImageryProvider` : implémente `Cesium.ImageryProvider` (`requestImage(x, y, level)` -> `createImageBitmap(blob)`).
- `installPMTilesResourceHook(cesiumResource, registry)` : intercepte les URLs `pmtiles://dataset/...` dans `Cesium.Resource` pour `Cesium3DTileset` et `CesiumTerrainProvider`.

---

## 5. Conventions de coordonnées (`TMS` vs `XYZ`)

- Dans les archives générées par `cesium-export --to-pmtiles`, le stockage peut suivre la convention **TMS** (origine en bas à gauche, héritée de MBTiles/quantized-mesh `tile_row`) ou **XYZ** (origine en haut à gauche).
- La configuration d'un dataset doit exposer explicitement :
  ```ts
  export interface DatasetConfig {
    url: string;          // URL vers .pmtiles ou .shards.json
    yScheme?: 'tms' | 'xyz'; // défaut: 'tms' pour terrain quantized-mesh, 'xyz' pour imagerie web standard
    tileFormat?: 'terrain' | 'webp' | 'png' | 'jpeg' | 'glb' | 'mvt';
  }
  ```
- Si `yScheme === 'tms'` et que la requête entrante est en `XYZ` (ou inversement selon le provider CesiumJS), appliquer `y_archive = (1 << z) - 1 - y_xyz` (ou `ny(z) - 1 - y` pour le profil géodésique CesiumJS `EPSG:4326` où `nx = 2^(z+1)` et `ny = 2^z`).
- **Attention profil géodésique CesiumJS (`EPSG:4326`)** : pour le terrain `quantized-mesh-1.0` et l'imagerie géodésique de ce projet, la grille à zoom `z` a `2^(z+1)` colonnes en `X` et `2^z` lignes en `Y`. La conversion TMS↔XYZ sur `Y` reste `y_flipped = (1 << z) - 1 - y`, mais `zxyToTileId(z, x, y)` dans PMTiles v3 utilise `n = 1 << z` (quadtree carré standard) lorsque `x < 2^z` ; vérifier l'alignement exact avec `cesium-export/src/pmtiles.rs` lors des tests d'intégration sur des tuiles d'hémisphère Est (`x >= 2^z`).

---

## 6. Performance, Cache & Résilience

1. **Déduplication des requêtes `Range` concurrentes (`in-flight coalescing`)** :
   - Lorsqu'une vue CesiumJS charge 20 tuiles simultanément au même niveau, les appels concurrents au même `leaf_dir` doivent partager une seule promesse `Promise<ArrayBuffer>`.
2. **Cache LRU multi-niveaux borné en mémoire** :
   - Niveau 1 : `Header + RootDir + Metadata` épinglés par shard (≈ 16–64 KiB/shard).
   - Niveau 2 : `LeafDirs` décodés en cache LRU (configurable, défaut `256` entrées ≈ 4–16 Mo).
   - Aucun cache mémoire massif de tuiles brutes (délégué au cache HTTP navigateur / CesiumJS).
3. **Gestion des erreurs réseau** :
   - Retry avec backoff exponentiel (max 2 retries) sur `429` / `503` / erreurs réseau transitoires.
   - En cas de `412 Precondition Failed` (si `If-Match: ETag` utilisé après mise à jour serveur d'un shard), invalider le cache `Header + RootDir + LeafDirs` du shard et réessayer une fois.
   - `404` / `416` sur tuile hors emprise -> retourner `null` (géré proprement comme absence de tuile).

---

## 7. Plan de Validation & Livrables Attendus

### Livrables du nouveau projet
1. Package TypeScript (`package.json`, `tsconfig.json`, build `tsup`/`vite` produisant ESM + `pmtiles-sw.js`).
2. Suite de tests automatisés (`vitest` / `playwright`) :
   - **Tests unitaires** : décodage header 127 octets, varints LEB128 `BigInt`, courbe de Hilbert jusqu'à `z = 22`, routage modulo sur `.shards.json`, coalescence `in-flight`, gestion `200 OK` refusé.
   - **Tests d'intégration réels** : lecture par HTTP `Range` d'une vraie archive `.pmtiles` et d'un jeu shardé (`*.shards.json`) générés par `cesium-export`, servis par un serveur statique local supportant `Range`.
   - **Test E2E navigateur** : affichage d'un terrain `quantized-mesh` + imagerie WebP + bâtiments 3D Tiles 1.1 dans CesiumJS sans aucun backend dynamique.
3. Exemples de configuration serveur statique fournis dans `deploy/` :
   - `.htaccess` (Apache / o2switch) avec `Accept-Ranges` + en-têtes CORS `Range`.
   - `nginx.conf` (snippet `location` avec `add_header` CORS + `Range`).
