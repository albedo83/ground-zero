# GROUND//ZERO — Globe WebGPU

**En ligne : https://airfall.dev/ground-zero/**

Simulateur de détonation nucléaire **à l'échelle réelle** sur un globe façon Google Earth :
relief, imagerie satellite, routes et bâtiments OpenStreetMap, explosion volumétrique cinématographique.
Three.js `WebGPURenderer` (repli WebGL 2 automatique). HUD repris de `../ground-zero`.

```bash
npm install
npm run dev        # http://127.0.0.1:5180
npm run build      # site statique dans dist/
```

Armes : 11 cartes (de la Davy Crockett, 20 t, à la Tsar Bomba, 50 Mt, dont les arsenaux actuels) et une carte
*OTHERS* qui liste 34 autres armes et essais par pays ; puissances estimées marquées ≈.

Raccourcis : `Espace` détoner · `1-4` vues (globe, cinéma, tactique, témoin) · `R` réinitialiser · clic sur le sol = nouvelle cible.

## L'explosion

| Élément | Technique |
|---|---|
| Boule de feu → champignon | Volume raymarché (TSL, 64 pas, saut du vide) : sphère → anneau tourbillonnaire, tige, nuage de base, coquille de Wilson ; bruit Perlin-Worley 3D ; corps noir, croûte refroidie et fissures incandescentes, tige en feu et chapeau éclairé par-dessous (durée du brasier allongée exprès) ; ombre du soleil, occlusion et lueur interne précalculées à chaque image dans une grille 64³ ; Henyey-Greenstein ; brume aérienne |
| Chronologie | `src/nuke/physics.js` (Glasstone & Dolan) : rayon de boule de feu, montée flottante, sommet du nuage, front de choc Sedov → Mach 1 |
| Onde de choc | Coquille qui réfracte l'image (`viewportSharedTexture`), front de poussière au sol |
| Ville | Bâtiments rasés/inclinés au passage du front selon la surpression, vaporisés dans la boule de feu, carbonisés, incendies aux étages bas |
| Incendies | Particules GPU : colonnes de fumée noire poussées par le vent, flammes HDR et braises ; foyers répartis dans la zone thermique sur la terre ferme (masque eau OpenFreeMap), embrasement sur ~10 min |
| Caméra | Flash qui sature, iris automatique réglé sur le brasier (le ciel s'assombrit tant qu'il brûle), lueur dans l'air, bloom HDR, grain/vignette, tremblement à l'arrivée du souffle, bandes cinéma |
| Son | Flash immédiat, boom retardé par la distance réelle (≈ 340 m/s), grondement filtré selon la surpression reçue |
| Temps | Temps réel pendant le flash et le souffle, puis accéléré « documentaire » (AUTO, jusqu'à 120×, facteur affiché en direct) ; sélecteur visible AUTO / 1× / 2× / 5× / 10×, qui clignote à la première accélération ; frise sur 30 min ou plus |
| Dissipation | Le vent d'altitude emporte le nuage : la tige se courbe (cisaillement) et se rompt, le chapeau s'étale puis s'efface (~20–25 min) |
| Type d'explosion | Au sol : terre aspirée, nuage sombre, tige épaisse. En altitude : nuage clair. Sur l'eau : colonne de vapeur blanche |
| Retombées | Estimation pédagogique (WSEG-10 simplifié) : panache de débit de dose drapé sur le relief (contours 1 / 10 / 100 rad/h et légende), front de dépôt, rideau de débris sous le nuage ; quasi nul en altitude |
| Rayonnement initial | Zone ≥ 500 rem reçue au flash : anneau violet avant la frappe, puis voile et bord en pointillés au sol |
| Vent | Vent local par défaut (vents d'ouest aux latitudes moyennes, alizés sous les tropiques, cisaillement avec l'altitude) ou direction et vitesse imposées (encart WIND) : il porte le nuage, la fumée et le panache |

## Données (0 €, appelées directement par le navigateur)

| Couche | Source |
|---|---|
| Imagerie | Sentinel-2 cloudless 2024 (EOX, CC BY-NC-SA) ou Esri World Imagery (quota) |
| Relief | AWS Terrain Tiles (Terrarium) |
| Routes + bâtiments 3D | OpenFreeMap (OpenMapTiles / OSM) |
| Frontières | Natural Earth 1:10m (domaine public, `public/borders.json`) ; limites OSM au zoom des routes |
| Noms de pays et de villes | OpenFreeMap, dans la langue du navigateur (repli anglais puis nom local) |
| Recherche | Photon (komoot) |

## Fichiers

- `src/globe.js`, `src/tileWorker.js`, `src/controls.js` : moteur de globe (quadtree, LOD, workers, caméra).
- `src/nuke/explosion.js` : volume, coquille de choc, voile au sol, lumière du flash.
- `src/nuke/buildingMaterial.js` : effondrement et incendies des bâtiments.
- `src/nuke/fires.js` : incendies au sol (fumée, flammes, braises).
- `src/nuke/fallout.js` : retombées (panache au sol, rideau de débris).
- `src/nuke/physics.js`, `src/nuke/sound.js` : physique et son (repris puis étendus de `../ground-zero`).
- `src/main.js` : rendu HDR, horloge de simulation, modes caméra, HUD.
- `src/labels.js` : noms des villes (couche « place » d'OpenFreeMap), triés par importance, sans chevauchement, dans la langue du navigateur.

Relief exagéré ×2 par défaut (curseur ×1 à ×4 dans Render pipeline), avec un éclairage rasant qui contraste les versants.

## Performances

Niveaux de qualité **Ultra / High / Medium / Low** (panneau Render pipeline, *Auto* par défaut) : résolution max,
résolution, nombre de pas et fréquence d'éclairage du nuage, bloom, réfraction du choc, finesse des tuiles, portée des bâtiments.
En *Auto*, la résolution s'adapte en continu puis le niveau descend/remonte selon la fluidité mesurée.
Rendu à la demande : ~4 images/s quand rien ne bouge. En 4K à résolution égale : Ultra 15 i/s → Low 69 i/s.

Moteur : WebGPU par défaut, WebGL 2 d'office sur les cartes AMD (globe noir constaté en WebGPU), au choix dans le
panneau Render pipeline (mémorisé) ou par `?renderer=webgl`. Sans choix explicite, une erreur WebGPU au démarrage ou
dans les 10 s qui suivent bascule seule en WebGL 2 ; ensuite, l'erreur s'affiche avec un bouton pour changer de moteur.

## Mobile

Mise en page paysage dédiée (HUD compact, vues en icônes), invite de rotation en portrait, double-tap pour plonger,
manifeste d'application web (plein écran depuis l'écran d'accueil).

## Publication

```bash
npx vite build --base=/ground-zero/
rsync -az --delete dist/ user@your-server:/var/www/ground-zero/
```

Servi par Caddy (`airfall.dev`) : page et manifeste en `no-cache`, fichiers versionnés en cache long.

## Licence

Code sous licence **MIT** (voir `LICENSE`).
Les données cartographiques chargées à l'exécution gardent leurs propres licences et attributions :
Sentinel-2 cloudless (EOX, CC BY-NC-SA 4.0), Esri World Imagery, AWS Terrain Tiles,
OpenFreeMap / OpenMapTiles © contributeurs OpenStreetMap (ODbL).

## Compteur mondial (`server/`)

Petit service Python sans dépendance (`server/counter.py`) qui totalise les frappes de tous les visiteurs.

- `GET /stats` → `{ strikes, deaths, injured, topWeapons, topCities, recent }` ; `POST /strike` ← `{ yieldKt, lat, lon, burst, weapon }`.
- Chaque frappe est journalisée dans `strikes.jsonl` (date, lieu arrondi à ~1 km, ville la plus proche, arme, puissance,
  type d'explosion ; jamais l'adresse IP). L'arme doit figurer dans `server/weapons.json` et la ville est déduite des
  coordonnées par le serveur : aucun texte libre du navigateur n'est enregistré ni affiché.
- La page affiche ces statistiques (« WORLD STATS » sous le compteur) : armes et villes les plus frappées, dernières frappes.
- Le serveur **recalcule lui-même les victimes** (portage exact de `src/nuke/physics.js`, table `server/cities.json`) :
  le navigateur n'envoie jamais de chiffres, impossible de les gonfler.
- Anti-spam : 1 frappe / 4 s et 40 / heure par adresse IP ; corps limité à 1 Ko ; valeurs validées.
- Stockage atomique dans un fichier JSON ; écoute en local uniquement.
- `server/gz-counter.service` : unité systemd isolée (utilisateur dynamique, système en lecture seule, 64 Mo max).

Installation (sur le serveur) :

```bash
sudo install -d /opt/ground-zero-counter && sudo install -m 644 server/counter.py server/cities.json server/weapons.json /opt/ground-zero-counter/
sudo install -m 644 server/gz-counter.service /etc/systemd/system/ && sudo systemctl enable --now gz-counter
```

Caddy relaie l'API sous le chemin du site :

```
handle_path /ground-zero/api/* {
	reverse_proxy 127.0.0.1:8787
}
```

Si l'API est injoignable (développement local, panne), la page retombe sur le compteur local du navigateur.
`server/cities.json` et `server/weapons.json` se régénèrent depuis `src/nuke/physics.js` si les villes ou les armes changent.

## Sécurité

- En-têtes servis par Caddy : HSTS (preload), **CSP stricte** sans `unsafe-inline` ni `eval`
  (scripts/styles du site uniquement ; connexions limitées aux fournisseurs de tuiles et de recherche),
  `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy`, `Permissions-Policy` minimale, COOP/CORP `same-origin`.
- Polices auto-hébergées (`public/fonts`, SIL OFL) : aucune requête vers Google Fonts.
- API du compteur : JSON obligatoire, origine vérifiée (`GZ_ALLOWED_ORIGINS`), anti-spam par IP,
  victimes recalculées côté serveur.
- Tester la CSP en local : `npx vite build --base=/ground-zero/ && GZ_CSP="…" npx vite preview --base=/ground-zero/`.

## Accessibilité (WCAG 2.2 AA)

Audit axe-core : 0 violation (page, fenêtre modale, détonation, mobile).
Zoom autorisé, repères (landmarks), noms accessibles, focus visible, lien d'évitement,
fenêtre modale avec piège de focus et Échap, annonces `aria-live` (cible, détonation, arrivée du souffle),
cibles tactiles ≥ 24 px, contraste ≥ 4,5:1, `prefers-reduced-motion` (pas de tremblement, flash adouci).
Globe au clavier : flèches (déplacer), `+`/`-` (zoom), PgPréc/PgSuiv (inclinaison), `Q`/`E` (rotation),
Entrée (cible au centre).

## Référencement

- Pages statiques indexables : `public/about/` (EN) et `public/fr/` (FR), liées entre elles (hreflang) et au simulateur.
- Sitemap à la racine du domaine (`/sitemap.xml`, sur le serveur) ; notification IndexNow (Bing, DuckDuckGo, Yahoo)
  avec la clé publique `public/<clé>.txt`.
