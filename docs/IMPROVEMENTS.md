# Roadmap & Improvements — `cesium-pmtiles`

Liste des suggestions d'amélioration pour le projet, classées par effort / impact.
Les cases sont cochées (`- [x]`) à mesure que les suggestions sont réalisées et commitées.

## 1. Gagnants rapides (peu d'effort, impact mesurable)

| # | Suggestion | Statut | Détail |
|---|------------|--------|--------|
| 1.1 | **HTTP `Priority` hints sur les Range fetches** | - [x] | Ajouter `{ priority: 'high' }` dans `fetch()` pour les tuiles de la vue courante, `'low'` pour le prefetch. À passer via `RangeFetchOptions`. |
| 1.2 | **Prédiction de direction de pan** | - [ ] | Mesurer le delta `(x,y)` entre deux `requestImage` consécutifs ; privilégier le prefetch dans la direction du mouvement. Heuristique simple dans `tile-prefetch.ts`. |
| 1.3 | **Bundle splitting / tree-shaking** | - [ ] | Séparer les entry points tsup (`pmtiles.js`, `cog.js`, `sw.js`) pour que les utilisateurs PMTiles purs n'embarquent pas le décodeur COG. |
| 1.4 | **ESLint + Prettier** | - [x] | Ajouter `.eslintrc`, `.prettierrc`, script `npm run lint`, intégrer dans `npm test` ou pré-commit. |

## 2. Architecture / performance (moyen effort)

| # | Suggestion | Statut | Détail |
|---|------------|--------|--------|
| 2.1 | **Composer dans un `OffscreenCanvas` inside the worker** | - [ ] | Transférer un `OffscreenCanvas` vers le worker pour y dessiner les tuiles, éviter le round-trip `Uint8ClampedArray` → `ImageData` → `ImageBitmap`. |
| 2.2 | **Cache persistant IndexedDB** | - [ ] | Option `idbCache: true` pour stocker métadonnées et tuiles décompressées entre rechargements de page (avec TTL + invalidation par ETag). |
| 2.3 | **Qualité adaptative (bandwidth-aware)** | - [ ] | Plafonner `maximumLevel` dynamiquement selon le temps de réponse des premières requêtes Range. Opt-in. |
| 2.4 | **Support des tailles de tuile non carrées** | - [ ] | Vérifier `computeTileNativeCoords` / `loadSourceTiles` avec `effTileW !== effTileL` et ajouter un test avec un COG non carré. |

## 3. Écosystème / intégration

| # | Suggestion | Statut | Détail |
|---|------------|--------|--------|
| 3.1 | **3D Tiles 1.1 / 3.2 amélioré** | - [ ] | Compléter le parsing des extensions connues dans `decodeQuantizedMesh` (normales, etc.). |
| 3.2 | **Playground interactif** | - [ ] | Exemple "sandbox" avec `<input>` d'URL COG et bouton "Load", basé sur `viewer.html`. |
| 3.3 | **Benchmarks A/B intégrés** | - [ ] | Script `examples/benchmarks/compare.mjs` mesurant temps de premier rendu + nombre de requêtes avec/sans option. |

## 4. Qualité / CI

| # | Suggestion | Statut | Détail |
|---|------------|--------|--------|
| 4.1 | **GitHub Actions CI** | - [x] | Workflow `.github/workflows/ci.yml` : `typecheck`, `test`, `build`, `validate:browser` sur `ubuntu-latest` avec Chromium. |
| 4.2 | **Couverture de tests** | - [ ] | Ajouter `vitest --coverage`, viser ≥ 80 % sur `src/core/`. |
| 4.3 | **Fixture generation in CI** | - [ ] | S'assurer que `generate-tiff-fixtures.py` est appelé si une fixture `examples/COG/test_*.tif` est manquante. |

## 5. À écarter (ne pas perdre de temps)

| # | Suggestion | Raison |
|---|------------|--------|
| 5.1 | Décodeur ZSTD WASM | +400–600 KO, complexité de chargement, l'erreur explicite actuelle (réencoder en DEFLATE) est acceptable. |
| 5.2 | Quantized-mesh à la volée depuis un DEM | Déjà écarté : CPU trop élevé, invariants fragiles. `HeightmapTerrainData` suffit. |
| 5.3 | WebSocket / WebTransport pour les tuiles | Les COG sont statiques sur HTTP Range ; aucun gain à changer le protocole. |

---

## Légende

- `- [ ]` non commencé
- `- [~]` en cours
- `- [x]` réalisé et commité

---

*Dernière mise à jour : 11 décembre 2026*
