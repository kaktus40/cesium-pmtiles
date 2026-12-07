# Guide Utilisateur — `cesium-pmtiles`

Ce guide explique comment **visualiser en 3D** vos archives `.pmtiles` (terrain, imagerie aérienne, bâtiments 3D Tiles 1.1) dans un navigateur web **sans aucun serveur applicatif** (pas de PHP, Node.js ou Python en production).

---

## 1. De quoi avez-vous besoin ?

- **Node.js** (version 18 ou plus récente) uniquement pour compiler le projet et lancer la démo en local.
- Des archives **PMTiles v3** (`.pmtiles` ou `<nom>.shards.json` + `*_pN.pmtiles`) générées par `cesium-export --to-pmtiles`.
- Un navigateur moderne (Chrome 80+, Firefox 113+, Safari 16.4+).

---

## 2. Lancer la démo locale en 3 étapes

### Étape 1 : Installer et compiler le projet
Ouvrez un terminal dans le dossier du projet :
```bash
npm install
npm run build
```

### Étape 2 : Lancer le serveur local
Par défaut, le serveur charge la démo Paris incluse dans `examples/pmtiles_demo/` :
```bash
node examples/cesium-demo/serve-demo.mjs
```

Pour utiliser votre propre dossier d'archives (`.pmtiles`, `.shards.json`, `*_meta.sqlite`) :
```bash
node examples/cesium-demo/serve-demo.mjs --data-dir /chemin/vers/vos/archives
```

### Étape 3 : Ouvrir la carte 3D dans votre navigateur
Ouvrez `http://127.0.0.1:8080/` (ou `http://localhost:8080/`).

Par défaut, la démo charge les 3 couches de Paris (`terrain_25m_z13.pmtiles`, `imagery_25m_z13.shards.json`, `buildings_3dtiles.shards.json`).  
Vous pouvez pointer vers **n'importe quels fichiers** directement dans l'URL :

```text
http://127.0.0.1:8080/?terrain=./data/terrain.shards.json&imagery=./data/ortho.pmtiles&imageryScheme=xyz&buildings=./data/batiments.shards.json
```

### Paramètres URL disponibles

| Paramètre | Rôle | Exemple |
| :--- | :--- | :--- |
| `terrain` | Chemin vers le `.pmtiles` ou `.shards.json` du relief | `?terrain=./data/terrain.pmtiles` |
| `imagery` | Chemin vers l'imagerie (`.pmtiles` ou `.shards.json`) | `&imagery=./data/ortho.pmtiles` |
| `imageryExt` | Format d'image (`webp`, `png`, `jpeg`) — défaut : `webp` | `&imageryExt=png` |
| `imageryScheme` | Convention Y de l'imagerie (`tms` ou `xyz`) — défaut : `tms` | `&imageryScheme=xyz` |
| `buildings` | Chemin vers les 3D Tiles 1.1 (`.pmtiles` ou `.shards.json`) | `&buildings=./data/batiments.shards.json` |
| `lon`, `lat`, `alt` | Cadrer la caméra 3D sur un point précis (degrés, mètres) | `&lon=2.35&lat=48.85&alt=1500` |

> **Astuce navigation privée :** en navigation privée sur Firefox, les Service Workers sont désactivés par sécurité. La démo détecte cela et bascule automatiquement en **Mode B (Providers directs)**. En fenêtre normale, elle utilise le **Mode A (Service Worker)**.

---

## 3. Mettre en ligne sur un hébergement statique (Production)

En production, vous n'avez besoin **d'aucun programme Node.js** : il suffit de déposer vos fichiers statiques (`.pmtiles`, `.shards.json`, `dist/pmtiles-sw.js` et votre `index.html`) sur :
- **Apache / hébergement mutualisé (ex. o2switch)** : copiez [deploy/.htaccess](../deploy/.htaccess) dans le dossier contenant vos `.pmtiles`.
- **Nginx** : ajoutez le bloc de [deploy/nginx.conf](../deploy/nginx.conf) dans votre `server { ... }`.
- **GitHub Pages** : le workflow [pages.yml](../.github/workflows/pages.yml) déploie automatiquement la démo Paris (les fichiers doivent rester `< 100 Mo` chacun et `< 1 Go` au total).
- **Stockage objet (Amazon S3, Cloudflare R2, MinIO)** : activez CORS avec les en-têtes `Range`, `If-None-Match`, `If-Modified-Since` autorisés et `Content-Range`, `Content-Length`, `Accept-Ranges`, `ETag` exposés.

### Vérifier que votre serveur supporte bien HTTP `Range`
Exécutez cette commande dans un terminal (remplacez l'URL par la vôtre) :
```bash
curl -I -H "Range: bytes=0-126" https://votre-domaine.fr/data/terrain.pmtiles
```
Vous devez voir **`HTTP/2 206`** (ou `HTTP/1.1 206 Partial Content`) et **`Content-Range: bytes 0-126/...`**.  
Si le serveur répond `200 OK`, cela signifie que `Accept-Ranges` est bloqué ou qu'un module de compression (gzip à la volée) interfère — vérifiez votre `.htaccess` ou `nginx.conf`.
