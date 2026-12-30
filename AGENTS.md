# Workspace Coding, Documentation & Release Rules (`cesium-pmtiles`)

Every feature, refactor, or fix **MUST** satisfy all gates below **before** any `git commit`, GitHub push, or npm publication.

---

## 1. Language Policy (English Only)

- **Strictly English everywhere in the repository**: all TypeScript source code, inline comments, module-level header comments, TSDoc comments (`/** ... */`), user/developer guides (`docs/*.md`), demo UI text and code comments (`examples/**/*`), deployment templates (`deploy/*`), configuration/comments in workflow files (`.github/workflows/*.yml`), Git commit messages, and this `AGENTS.md` file itself **MUST** be written in clear, idiomatic English.

---

## 2. Code Maintainability & Modularity

- **File size & cohesion**: keep source files focused and readable (target **< 600 lines** per source file). Split any substantial feature into coherent modules organized by responsibility (for example: `core/` for PMTiles/sharding logic, `cesium/` for CesiumJS providers/hooks, `sw/` for Service Worker routing, and small focused files such as `archive.ts`, `range-fetcher.ts`, `hilbert.ts`, `subtileset-resolver.ts`).
- **Strict Separation of Concerns (SoC)**: each module must own a single, well-defined layer of responsibility. Never mix CesiumJS provider/resource-hook logic, Service Worker routing, or DOM/UI concerns into `src/core/` (and keep `src/entries/pmtiles.ts` free of COG decoder code, verified by `npm run test:bundle`).
- **Module-level header comment**: every TypeScript source file must start with a short header comment explaining its purpose, its role in the data flow, and its key design decisions/invariants.
- **Comprehensive TSDoc (`/** ... */`)**: every exported function, class, interface, type, enum (and non-trivial internal helper/field) must have a TSDoc comment specifying intent, inputs/outputs, units (bytes, milliseconds, degrees, radians, zoom levels, tile coordinates), and important invariants (for example: `BigInt` byte offsets/tile IDs, HTTP `Range`/`206` semantics, TMS vs XYZ Y scheme, shard routing `x % shard_count`, gzip detection).
- **Reuse & deduplication**: avoid duplicating logic; reuse existing helpers and abstractions across `src/core`, `src/cesium`, and `src/sw` (for example URL/path resolution, Y-scheme handling, range reads, and PMTiles metadata/resource resolution).

---

## 3. Pedagogical Documentation (User & Zero-Prerequisite Developer)

Every new feature, API, option, or integration mode must update the relevant documentation in English:

- **User Documentation** (`docs/USER_GUIDE.md` and `README.md`):
  - Explain what the feature is for, when to use it, its trade-offs (network requests, browser compatibility, static-hosting constraints, memory/CPU cost), and provide ready-to-copy TypeScript/JavaScript and CLI examples.
  - Keep examples runnable against the included demo (`examples/cesium-demo/` + `examples/pmtiles_demo/`) when possible.
- **Zero-Prerequisite Developer Documentation** (`docs/DEVELOPER_GUIDE.md`):
  - Explain **why** the feature exists and the underlying web/GIS/3D concepts in plain, accessible words for a developer with no prior domain background (HTTP byte ranges, PMTiles directory structure, Hilbert tile IDs, TMS vs XYZ, quantized-mesh terrain, 3D Tiles/GLB resources, Service Workers, CORS/ETag/Cache-Control), linking to the exact source modules.
  - **All acronyms and abbreviations MUST be expanded, explained, and illustrated**: never leave an unexplained acronym (such as `PMTiles`, `COG`, `HTTP Range`, `TMS`, `XYZ`, `COPC`, `MVT`, `FGB`, `OPFS`, `IDB`, `SW`, `CORS`, `ETag`, `STAC`, `NDVI`, `DEM`, `WGS84`, `CRS`, `EPSG`, `LRU`). Every acronym must be written out in full on first use, explained in plain language, and accompanied by a concrete example or visual illustration.
- **Diagrams & Visuals**:
  - Whenever a new pipeline step or architectural concept is introduced, update or add a clear diagram/visual (for example a Mermaid diagram in docs/README or an updated image asset) and make sure it matches the implemented behavior.

---

## 4. Systematic README, Examples & Prerequisites Pass

- Review and update the **root `README.md`** for every user-visible change (feature summary, integration modes, API/options, demo commands, deployment notes, and links to guides/examples).
- **Verify and update prerequisites**: whenever a feature, demo, or deployment path introduces or changes a runtime/build/tooling dependency, update **runtime, build, and optional external prerequisites** in `README.md` and the relevant docs (`docs/USER_GUIDE.md`, `docs/DEVELOPER_GUIDE.md`).
  - Typical prerequisites to keep accurate: Node.js version, npm, browser capabilities (HTTP `Range`/`206`, Service Worker/HTTPS constraints), and static-host requirements (CORS, `Accept-Ranges`, `Content-Range`, ETag/cache headers).
- Update **`examples/cesium-demo/`** and **`deploy/`** templates when integration behavior or hosting requirements change.
- Before any npm release, review and update `package.json` metadata and published content (`name`, `version`, `description`, `license`, `repository`, `homepage`, `bugs`, `exports`, `types`, `files`, `keywords`, `engines`, peer dependencies).

---

## 5. Executable Examples & "With vs Without" Comparisons

- Every new feature must ship with an **end-to-end runnable example** (preferably in `examples/`) using either the included lightweight local dataset (`examples/pmtiles_demo/`) or another small, documented, reproducible dataset.
- Whenever a feature introduces **comparable modes or options** (Service Worker vs direct providers, single PMTiles vs sharded manifest, `meta_sqlite` vs `tileset_json`/static subtilesets, compressed vs uncompressed data paths, caching on/off, etc.), add a **side-by-side comparison example or script** that prints/measures observable differences (HTTP request count, bytes transferred, load time, tile count, visible output/limitations).
- Run all added or affected examples/smoke checks and confirm they succeed cleanly before committing.

---

## 6. Mandatory Quality Gate Before Commit / GitHub Push / npm Release

Run and verify (0 errors, 0 failing tests) before every commit or release:

1. `npm run typecheck`
2. `npm test`
3. `npm run build`
4. Verify generated build artifacts exist after build-affecting changes: `dist/index.js`, `dist/index.d.ts`, `dist/core/index.js`, `dist/core/index.d.ts`, `dist/cesium/index.js`, `dist/cesium/index.d.ts`, `dist/pmtiles-sw.js`.
5. Run all newly added or impacted examples/smoke checks in `examples/` (at minimum, start `node examples/cesium-demo/serve-demo.mjs` and confirm the affected flow works).
6. Verify prerequisites and deployment notes in `README.md`, `docs/USER_GUIDE.md`, `docs/DEVELOPER_GUIDE.md`, and `deploy/` match current runtime/build/hosting requirements.
7. Check `git status -s`: never commit `node_modules/`, `dist/` (unless explicitly requested), local datasets/caches, `roadmaps/`, `input/`, `output/`, `work/`, `.tmp/`, or any temporary/scratch file.
8. **Before any npm publication**:
   - Verify `package.json` metadata and export map are correct and the version is intentional.
   - Run `npm pack --dry-run` and inspect the packaged contents.
   - Run the publish dry-run flow appropriate for the release process.
9. Never run `git push` or `npm publish` without an explicit request from the user.

---

## 7. Mandatory Two-Pass Self-Critique, Optimization & Documentation Gate

Every non-trivial feature, bugfix, or ticket **MUST** undergo **at least two full review-and-validation passes** before presenting final validation or preparing a release:

1. **Pass 1 (Implementation + Initial Tests + Initial Docs)**:
   - Implement the feature/fix following modularity (`< 600` lines/file target), SoC, and zero duplication.
   - Update user documentation (`README.md`, `docs/USER_GUIDE.md`) and zero-prerequisite developer documentation (`docs/DEVELOPER_GUIDE.md`, expanding every acronym and adding diagrams) alongside the code so documentation stays aligned from the first pass.
   - Add unit tests (`tests/`) covering both default/disabled and new/enabled paths.
   - Run `npm run typecheck && npm run lint && npm run test:coverage && npm run build && npm run test:bundle`.
2. **Pass 2 (Systematic Self-Critique, Bug Hunt, Optimization & Documentation Alignment)**:
   - Re-read the full diff critically to hunt for edge-case bugs, memory leaks, cache/byte-accounting inconsistencies, and performance bottlenecks.
   - Apply all identified fixes, performance optimizations, and modular refactors.
   - Re-align and enrich all documentation (`README.md`, `docs/USER_GUIDE.md`, `docs/DEVELOPER_GUIDE.md`, `CHANGELOG.md`) in English so every optimization, edge case, acronym, and diagram reflects the final code for zero-prerequisite developers.
   - Re-run the full verification gate (`npm run typecheck && npm run lint && npm run test:coverage && npm run build && npm run test:bundle`) **after the final edit** and confirm 0 errors/0 failures before presenting the summary and visual testbook.
