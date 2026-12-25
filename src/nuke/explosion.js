// Explosion nucléaire à l'échelle réelle, posée sur le globe :
//  - nuage volumétrique raymarché (boule de feu → anneau tourbillonnaire → champignon, tige, nuage de base,
//    coquille de Wilson), émission de corps noir, auto-ombrage, diffusion de Henyey-Greenstein, brume aérienne ;
//  - coquille de choc qui réfracte l'image (viewportSharedTexture) ;
//  - voile au sol drapé sur le relief : anneaux d'effets, brûlure thermique, incendies, front de poussière ;
//  - lumière ponctuelle du flash qui éclaire terrain et bâtiments.

import * as THREE from 'three/webgpu';
import {
  Fn, If, Loop, Break, Discard, uniform, vec2, vec3, vec4, float, positionLocal, length, max, min, mix,
  smoothstep, clamp, exp, pow, dot, normalize, texture3D, screenCoordinate, fract, sin, cos, atan, abs, sqrt,
  attribute, viewportSharedTexture, screenUV, normalView, positionViewDirection, cameraNear, cameraFar,
  logarithmicDepthToViewZ, step, select, floor, texture, uv,
} from 'three/tsl';
import { geodeticToEcef, ecefToGeodetic, enu } from '../geo.js';
import { explosionTimeline } from './physics.js';
import { getNoiseTexture } from './noise3d.js';
import { damage } from './damage.js';
import { Fires } from './fires.js';
import { Fallout } from './fallout.js';

// le nombre de pas dépend du niveau de qualité (uniforme : pas de recompilation)

export class Explosion {
  // volumeScene : scène dédiée au nuage (rendue à demi-résolution puis composée) ;
  // sceneDepth : profondeur de la scène principale, pour que relief et bâtiments masquent le nuage
  constructor(globe, { volumeScene, sceneDepth }) {
    this.globe = globe;
    this.group = new THREE.Group();
    globe.group.add(this.group);
    this.volumeRoot = new THREE.Group();
    volumeScene.add(this.volumeRoot);
    this.sceneDepth = sceneDepth;
    this.effects = null;
    this.state = null;
    this.detonated = false;
    this.t = 0;
    this.frame = new THREE.Matrix4();
    this.origin = new THREE.Vector3();
    this.basis = { e: new THREE.Vector3(), u: new THREE.Vector3(), s: new THREE.Vector3() };
    this.noise = getNoiseTexture();
    this.lightEvery = 1;  // éclairage du nuage recalculé toutes les n images
    this.bakeCount = 0;

    this.U = {
      camLocal: uniform(new THREE.Vector3()),
      steps: uniform(80, 'int'),
      camFwd: uniform(new THREE.Vector3(0, 0, -1)),
      extent: uniform(new THREE.Vector3(1, 1, 1)),
      grid: uniform(new THREE.Vector2(1, 1)), // grille d'éclairage : demi-largeur, hauteur (m)
      shear: uniform(1),                      // étirement dû au vent : borne le saut du vide
      skin: uniform(0),                       // refroidissement de la surface de la boule de feu
      fire: uniform(0),                       // incandescence de la tige et du chapeau (0..1)
      gain: uniform(1),                       // inverse de l'exposition : les flammes gardent leur éclat quand l'iris se ferme
      fill: uniform(1),                       // débouche un peu la fumée au soleil quand l'iris se ferme
      t: uniform(0),
      hob: uniform(0),
      capC: uniform(0), capMajor: uniform(1), capMinor: uniform(1), toroid: uniform(0),
      stemTop: uniform(0), stemR: uniform(1), stemVis: uniform(0),
      surgeR: uniform(1), surgeH: uniform(1), surgeDen: uniform(0),
      wilson: uniform(0), wilsonR: uniform(1),
      coreTemp: uniform(6000), bright: uniform(0), coreFade: uniform(1),
      roll: uniform(0), age: uniform(0),
      drift: uniform(new THREE.Vector2()),  // dérive du chapeau (m, repère local est/sud)
      driftC: uniform(new THREE.Vector2()), // point de contrôle : la tige se courbe avec le cisaillement
      dirty: uniform(0),                    // 1 = explosion au sol : terre aspirée, nuage sombre
      water: uniform(0),                    // 1 = explosion sur l'eau : colonne de vapeur blanche
      fade: uniform(1),                    // dissipation finale du chapeau et de la tige
      sunDir: uniform(new THREE.Vector3(0.4, 0.8, 0.3)),
      visibility: uniform(60000),
      hazeColor: uniform(new THREE.Color(0.3, 0.52, 0.88)),
    };

    this.buildVolume();
    this.buildShockShell();
    this.buildGroundOverlay();
    this.fires = new Fires(this);
    this.fallout = new Fallout(this);

    this.light = new THREE.PointLight(0xffe2b8, 0, 0, 2);
    this.group.add(this.light);
    this.group.visible = false;
  }

  // ---------- Repère local : x = est, y = haut, z = sud ----------

  setTarget(lat, lon) {
    this.lat = lat; this.lon = lon;
    const latR = THREE.MathUtils.degToRad(lat), lonR = THREE.MathUtils.degToRad(lon);
    this.groundH = this.globe.groundHeight(latR, lonR);
    const { east, north, up } = enu(latR, lonR);
    this.basis.e.set(...east);
    this.basis.u.set(...up);
    this.basis.s.set(-north[0], -north[1], -north[2]);
    this.origin.set(...geodeticToEcef(latR, lonR, this.groundH));
    this.frame.makeBasis(this.basis.e, this.basis.u, this.basis.s).setPosition(this.origin);
    for (const m of [this.volume, this.shell, this.overlay]) {
      m.matrix.copy(this.frame);
      m.matrixWorldNeedsUpdate = true;
    }
    this.rebuildOverlayHeights();
    this.group.visible = true;
  }

  // point zéro sur l'eau ? (mer, lac : la colonne devient de la vapeur blanche)
  async detectWater() {
    try {
      const pts = new Float64Array([this.lon, this.lat]);
      const { land } = await this.globe.pool.run({ type: 'landmask', points: pts, ...this.gzTile() });
      this.U.water.value = land[0] ? 0 : 1;
    } catch { /* tuiles vectorielles indisponibles : sol par défaut */ }
  }

  // tuile z14 du point zéro : sert à router les requêtes vers le worker qui a déjà ces tuiles en cache
  gzTile() {
    // niveau du masque terre/eau : fin en ville (z14 ≈ 2,4 km par tuile), plus grossier pour les grandes zones
    const outer = this.O?.outer.value || 3000;
    const z = Math.max(9, Math.min(14, Math.round(14 - Math.log2(Math.max(1, outer / 3000)))));
    const n = 2 ** z, latR = THREE.MathUtils.degToRad(this.lat);
    return {
      maskZoom: z,
      z,
      x: Math.floor((this.lon + 180) / 360 * n),
      y: Math.floor((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2 * n),
    };
  }

  toLocal(ecef, out = new THREE.Vector3()) {
    const d = ecef.clone().sub(this.origin);
    return out.set(d.dot(this.basis.e), d.dot(this.basis.u), d.dot(this.basis.s));
  }

  setEffects(effects) {
    this.effects = effects;
    const o = this.O;
    const r = effects.radii;
    o.rFb.value = r.fireballM; o.r20.value = r.blast20PsiM; o.r5.value = r.blast5PsiM;
    o.rTh.value = r.thermalM; o.r1.value = r.blast1PsiM; o.rRad.value = r.radiation500RemM;
    o.outer.value = Math.max(r.blast1PsiM, r.thermalM, r.radiation500RemM) * 1.15;
    if (this.lat !== undefined) this.rebuildOverlayHeights();
  }

  detonate() {
    this.detonated = true;
    this.t = 0;
    this.O.rings.value = 0;
    damage.active.value = 1;
    this.fires.place();
    this.fallout.start();
    this.detectWater();
  }

  reset() {
    this.detonated = false;
    this.t = 0;
    this.O.rings.value = 1;
    damage.active.value = 0;
    damage.time.value = 0;
    damage.shockR.value = 0;
    this.volume.visible = false;
    this.shell.visible = false;
    this.light.intensity = 0;
    this.fires.reset();
    this.fallout.reset();
    this.U.water.value = 0;
  }

  // ---------- Nuage volumétrique ----------

  buildVolume() {
    const U = this.U, tex = this.noise;
    const n3 = (q) => texture3D(tex, q).level(0);
    const lob = (n) => float(1.0).sub(abs(n.mul(2.0).sub(1.0)));

    // le vent d'altitude emporte le nuage : décalage croissant avec la hauteur (la tige s'incline)
    const windOffset = (y) => {
      const l = clamp(y.div(max(U.capC, 1.0)), 0.0, 1.0);
      const off = U.driftC.mul(l.mul(float(1.0).sub(l)).mul(2.0)).add(U.drift.mul(l.mul(l)));
      return vec3(off.x, 0.0, off.y);
    };

    // Formes nues (sans bruit), dans le repère redressé du nuage
    const shapes = (p) => {
      const r = length(p.xz).toVar();
      const dy = p.y.sub(U.capC);
      const sphereD = length(vec3(p.x, dy, p.z)).sub(U.capMinor);
      const torusD = length(vec2(r.sub(U.capMajor), dy.mul(1.25))).sub(U.capMinor);
      const domeD = length(vec3(p.x, dy.sub(U.capMinor.mul(0.32)).mul(1.45), p.z)).sub(U.capMajor.mul(0.5).add(U.capMinor.mul(0.78)));
      const cap = mix(sphereD, min(torusD, domeD), U.toroid).toVar();
      const yn = clamp(p.y.div(max(U.stemTop, 1.0)), 0.0, 1.0);
      const flare = float(1.0).add(exp(yn.mul(-6.0)).mul(1.8)).add(pow(yn, 6.0).mul(1.6));
      const stem = max(r.sub(U.stemR.mul(flare)), max(p.y.sub(U.stemTop), p.y.negate())).toVar();
      const surgeD = length(vec2(r.sub(U.surgeR.mul(0.7)).div(U.surgeR.mul(0.34).add(1.0)), p.y.div(U.surgeH.mul(1.3).add(1.0)))).sub(1.0).mul(U.surgeH);
      const pedD = length(vec2(r.div(U.stemR.mul(4.0).add(U.surgeR.mul(0.22)).add(1.0)), p.y.div(U.surgeH.mul(1.5).add(1.0)))).sub(1.0).mul(U.surgeH);
      const ground = min(surgeD, pedD).toVar();
      const wilson = abs(length(vec3(p.x, p.y.sub(U.hob), p.z)).sub(U.wilsonR)).sub(U.wilsonR.mul(0.05)).toVar();
      return { r, dy, cap, stem, ground, wilson };
    };

    // Distance garantie sans matière (formes gonflées du relief maximal du bruit) : le rayon saute le vide
    const emptyDistance = (s) => {
      const far = float(1e9);
      const cap = s.cap.sub(U.capMinor.mul(0.64)).div(1.45);
      const stem = select(U.stemVis.greaterThan(0.001), s.stem.sub(U.stemR.mul(1.25)).div(1.5), far);
      const ground = select(U.surgeDen.greaterThan(0.001), s.ground.sub(U.surgeH.mul(1.16)), far);
      const wilson = select(U.wilson.greaterThan(0.001), s.wilson.sub(U.wilsonR.mul(0.09)), far);
      return min(min(cap, stem), min(ground, wilson)).div(U.shear);
    };

    // Densité. fine = false : version à 3 lectures de bruit, pour précalculer l'éclairage.
    // Chaque partie n'est calculée que si le point en est proche : la poussière ne paie pas le bruit du chapeau.
    const field = (p, s, fine) => {
      const capDen = float(0.0).toVar(), stemDen = float(0.0).toVar(), surgeDen = float(0.0).toVar(), wDen = float(0.0).toVar();
      const heat = float(0.0).toVar(), relief = float(0.0).toVar(), creases = float(0.0).toVar(), stemRelief = float(0.0).toVar(), stemHeat = float(0.0).toVar();

      If(s.cap.lessThan(U.capMinor.mul(0.64)), () => {
        // Anneau tourbillonnaire : advection poloïdale du bruit (monte au centre, retombe au bord)
        const pol = atan(s.dy, s.r.sub(U.capMajor)).sub(U.roll);
        const k = U.capMinor.mul(0.28);
        const rr = s.r.add(k.mul(sin(pol))).div(max(s.r, 1.0));
        const qCap = vec3(p.x.mul(rr), p.y.add(k.mul(cos(pol))), p.z.mul(rr)).div(U.capMinor.mul(1.6)).toVar();
        const q0 = qCap.mul(0.42).add(vec3(0.0, U.age.mul(-0.004), 0.0));
        const q1 = qCap.mul(0.6).add(vec3(0.13, 0.57, 0.29));
        const nc = n3(q0);
        // « choux-fleurs » : le bruit cellulaire bombe chaque lobe et creuse un pli net entre eux
        const big = (a, b) => a.r.mul(0.45).add(b.g.mul(0.38)).add(0.06);
        const billow = nc.r.mul(0.45).add(0.34).toVar();
        if (fine) {
          const nm = n3(q1);
          const nd = n3(qCap.mul(2.6).add(vec3(0.31, 0.17, 0.0)));
          const ne = n3(qCap.mul(6.1).add(vec3(0.71, 0.05, 0.43)));
          const b0 = big(nc, nm).toVar();
          billow.assign(b0.add(nd.g.mul(0.12)).add(ne.g.mul(0.06)));
          // creux entre les petits lobes seulement : les grandes ondulations feraient de larges taches chaudes
          creases.assign(smoothstep(0.52, 0.27, nm.g.mul(0.5).add(nd.g.mul(0.35)).add(ne.g.mul(0.15))));
          // pente des lobes vers le soleil : modelé fin sans évaluer le champ une deuxième fois
          const e = U.sunDir.mul(0.09);
          relief.assign(b0.sub(big(n3(q0.add(e.mul(0.42))), n3(q1.add(e.mul(0.6))))));
        }
        const capD = s.cap.sub(billow.sub(0.45).mul(U.capMinor).mul(1.05)).toVar();
        capDen.assign(smoothstep(U.capMinor.mul(0.04), U.capMinor.mul(-0.12), capD).mul(float(9.0).div(U.capMinor)).mul(U.fade));
        if (fine) {
          // Chaleur : cœur profond + crevasses entre les lobes ; boule de feu entière au début
          const depth = clamp(capD.negate().div(U.capMinor.mul(0.55)), 0.0, 1.0);
          const throat = exp(length(vec3(p.x, p.y.sub(U.capC.sub(U.capMinor.mul(0.6))).mul(1.8), p.z)).div(U.capMinor).pow(2.0).negate().mul(1.6));
          const capHeat = depth.mul(0.7).add(creases.mul(0.6)).add(throat.mul(0.6)).add(float(1.0).sub(U.toroid).mul(0.9));
          // la peau refroidit la première : croûte de fumée sombre, fissures encore incandescentes
          const skin = mix(float(1.0), clamp(creases.mul(throat.mul(0.6).add(0.95)).add(depth.mul(0.45)).add(0.06), 0.0, 1.0), U.skin);
          heat.assign(capHeat.mul(skin));
        }
      });

      // Tige aspirée
      If(U.stemVis.greaterThan(0.001).and(s.stem.lessThan(U.stemR.mul(1.25))), () => {
        const qS = vec3(p.x, p.y.mul(0.6).sub(U.age.mul(U.stemR).mul(0.35)), p.z).div(U.stemR.mul(3.0)).toVar();
        const ns = n3(qS.mul(0.6).add(vec3(0.5, 0.0, 0.2))).r.toVar();
        if (fine) {
          const nt = n3(vec3(qS.z, qS.y, qS.x).mul(1.4));
          ns.assign(ns.mul(0.55).add(lob(nt.b).mul(0.25)).add(nt.g.mul(0.22)));
          stemRelief.assign(ns.sub(0.5).mul(0.35));
          // la tige aspire l'air brûlant : flammes dans les creux, volutes de fumée sombre sur les bosses
          If(U.fire.greaterThan(0.01), () => {
            const nf = n3(qS.mul(2.3).add(vec3(0.17, 0.61, 0.38)));
            stemHeat.assign(float(1.0).sub(smoothstep(0.3, 0.64, ns.mul(0.5).add(nf.g.mul(0.3)).add(nf.r.mul(0.2)))));
          });
        }
        const stemD = s.stem.sub(ns.sub(0.5).mul(U.stemR).mul(2.2));
        stemDen.assign(smoothstep(U.stemR.mul(0.1), U.stemR.mul(-0.25), stemD).mul(float(2.6).div(U.stemR)).mul(U.stemVis).mul(U.fade));
      });

      // Nuage de base (poussière) + piédestal
      If(U.surgeDen.greaterThan(0.001).and(s.ground.lessThan(U.surgeH.mul(1.16))), () => {
        const qG = p.div(U.surgeH.mul(2.2)).add(vec3(0.0, U.age.mul(-0.01), 0.7));
        // une échelle liée au rayon casse la répétition du bruit sur les grands nuages
        const wide = n3(p.div(U.surgeR.mul(1.15).add(1.0)).add(vec3(0.23, 0.0, 0.61))).toVar();
        const ng = wide.r.mul(0.5).add(0.25).toVar();
        if (fine) {
          const nh = n3(qG.mul(0.31).add(wide.xyz.mul(0.55)));
          ng.assign(wide.r.mul(0.4).add(nh.r.mul(0.35)).add(n3(vec3(qG.z, qG.x, qG.y).mul(0.83).add(wide.zxy.mul(0.4))).b.mul(0.25)));
        }
        const groundD = s.ground.sub(ng.sub(0.5).mul(U.surgeH).mul(1.7));
        surgeDen.assign(smoothstep(U.surgeH.mul(0.3), U.surgeH.mul(-0.6), groundD).mul(float(0.55).div(U.surgeH)).mul(U.surgeDen));
      });

      const above = smoothstep(-2.0, 6.0, p.y);
      if (!fine) return { total: capDen.add(stemDen).add(surgeDen).mul(above) };

      // Coquille de condensation de Wilson
      If(U.wilson.greaterThan(0.001).and(s.wilson.lessThan(U.wilsonR.mul(0.09))), () => {
        const nw = n3(p.div(U.wilsonR.mul(0.6)).add(vec3(0.31, 0.17, 0.0))).b;
        const wd = s.wilson.sub(nw.sub(0.5).mul(U.wilsonR).mul(0.12));
        wDen.assign(smoothstep(U.wilsonR.mul(0.02), U.wilsonR.mul(-0.03), wd).mul(float(0.9).div(U.wilsonR.mul(0.1))).mul(U.wilson));
      });

      const sum = max(capDen.add(stemDen).add(surgeDen).add(wDen), 1e-9).toVar();
      const capW = capDen.div(sum).toVar();
      return {
        total: sum.mul(above).toVar(),
        heat: heat.mul(capW).toVar(),
        stemHeat: stemHeat.mul(stemDen.div(sum)).toVar(),
        dust: stemDen.add(surgeDen).div(sum).toVar(),
        wFrac: wDen.div(sum).toVar(),
        relief: relief.mul(capW).add(stemRelief.mul(stemDen.div(sum))).toVar(),
        crevice: creases.mul(capW).toVar(),
      };
    };

    const lightAt = this.buildLightAtlas(windOffset, shapes, field);

    // Corps noir approché (K → RGB linéaire normalisé)
    const blackbody = Fn(([T]) => {
      const c1 = vec3(1.0, 0.08, 0.0), c2 = vec3(1.0, 0.33, 0.04), c3 = vec3(1.0, 0.62, 0.28), c4 = vec3(1.0, 0.92, 0.84), c5 = vec3(0.85, 0.9, 1.0);
      const a = mix(c1, c2, smoothstep(900.0, 1700.0, T));
      const b = mix(a, c3, smoothstep(1700.0, 3000.0, T));
      const c = mix(b, c4, smoothstep(3000.0, 5500.0, T));
      return mix(c, c5, smoothstep(6500.0, 9000.0, T));
    });

    const hg = (c, g) => float(1.0 - g * g).div(pow(float(1.0 + g * g).sub(c.mul(2.0 * g)), 1.5).mul(4.0 * Math.PI));

    const march = Fn(() => {
      const ro = U.camLocal;
      const pExit = positionLocal.mul(U.extent);
      const rd = normalize(pExit.sub(ro)).toVar();
      const Rb = U.extent.x, Hb = U.extent.y;

      // intersection rayon / cylindre englobant
      const a = dot(rd.xz, rd.xz);
      const b = dot(ro.xz, rd.xz).mul(2.0);
      const c = dot(ro.xz, ro.xz).sub(Rb.mul(Rb));
      const disc = b.mul(b).sub(a.mul(c).mul(4.0));
      If(disc.lessThan(0.0), () => { Discard(); });
      const sd = sqrt(max(disc, 0.0));
      const t0 = b.negate().sub(sd).div(a.mul(2.0).add(1e-9));
      const t1 = b.negate().add(sd).div(a.mul(2.0).add(1e-9));
      const ty0 = float(0.0).sub(ro.y).div(rd.y);
      const ty1 = Hb.sub(ro.y).div(rd.y);
      const tNear = max(max(min(t0, t1), min(ty0, ty1)), 0.0).toVar();
      const tFar = min(max(t0, t1), max(ty0, ty1)).toVar();
      // la scène opaque (relief, bâtiments) arrête le rayon
      const viewZ = logarithmicDepthToViewZ(this.sceneDepth.sample(screenUV).r, cameraNear, cameraFar);
      const tScene = viewZ.negate().div(max(dot(rd, U.camFwd), 1e-4));
      tFar.assign(min(tFar, tScene));
      If(tFar.lessThanEqual(tNear), () => { Discard(); });

      // décalage de départ en bruit blanc (hash de D. Hoskins) : un motif structuré, une fois la passe
      // agrandie depuis sa basse résolution, devenait une grille de points visible ; le bruit blanc se lisse
      const h3 = fract(vec3(screenCoordinate.x, screenCoordinate.y, screenCoordinate.x).mul(0.1031)).toVar();
      h3.addAssign(dot(h3, vec3(h3.y, h3.z, h3.x).add(33.33)));
      const jitter = fract(h3.x.add(h3.y).mul(h3.z)).toVar();

      const sun = U.sunDir;
      const cosT = dot(rd, sun);
      const phase = mix(hg(cosT, -0.25), hg(cosT, 0.55), 0.65).mul(4.0 * Math.PI).toVar();
      // diffusion multiple (Wrenninge 2013, repris par Frostbite) : octaves de moins en moins atténuées,
      // de poids et d'anisotropie décroissants ; sans elle un nuage épais ressemble à de la fumée noire
      const msPhase = [0.5, 0.25, 0.125].map((k) => mix(hg(cosT, -0.25 * k), hg(cosT, 0.55 * k), 0.65).mul(4.0 * Math.PI).toVar());
      // lumière du ciel (par le haut) et rebond du sol éclairé par le soleil (par le bas)
      const groundLit = clamp(sun.y, 0.0, 1.0).mul(0.9).add(0.1);

      // albédo : NO₂ brun-rouge qui blanchit avec la condensation, poussière, vapeur blanche
      // explosion au sol : la terre aspirée assombrit tout le nuage ; sur l'eau : vapeur blanche
      const capLate = mix(vec3(0.54, 0.52, 0.51), vec3(0.33, 0.3, 0.28), U.dirty);
      const capEarly = mix(vec3(0.27, 0.19, 0.14), vec3(0.15, 0.115, 0.09), U.dirty);
      const capDry = mix(capEarly, capLate, smoothstep(30.0, 180.0, U.t));
      const capAlb = mix(capDry, vec3(0.6, 0.62, 0.66), U.water.mul(smoothstep(4.0, 40.0, U.t))).toVar();
      const dustAlb = mix(mix(vec3(0.34, 0.3, 0.26), vec3(0.2, 0.17, 0.14), U.dirty), vec3(0.58, 0.6, 0.64), U.water).toVar();
      const sunCol = vec3(1.75, 1.56, 1.3);

      const acc = vec3(0.0).toVar();
      const trans = float(1.0).toVar();
      const tHit = float(0.0).toVar();
      const tc = tNear.add(tFar.sub(tNear).div(float(U.steps)).mul(jitter).mul(0.5)).toVar();

      Loop({ start: 0, end: U.steps, type: 'int' }, ({ i }) => {
        If(trans.lessThan(0.015).or(tc.greaterThanEqual(tFar)), () => { Break(); });
        const p0 = ro.add(rd.mul(tc)).toVar();
        const p = p0.sub(windOffset(p0.y)).toVar();
        const s = shapes(p);
        // pas fin dans le chapeau, plus large dans la poussière diffuse ; il s'allonge quand le nuage devient
        // opaque, et juste assez pour que le budget couvre le reste du rayon
        const grain = select(s.cap.lessThan(U.capMinor.mul(0.64)), U.capMinor.mul(0.05),
          max(U.capMinor.mul(0.05), select(s.stem.lessThan(U.stemR.mul(1.25)), U.stemR.mul(0.16), U.surgeH.mul(0.3))));
        const ds = min(max(max(grain, tc.mul(0.0008)).mul(float(2.2).sub(trans.mul(1.2))), tFar.sub(tc).div(float(U.steps.sub(i)))), tFar.sub(tc)).toVar();
        const gap = emptyDistance(s).toVar();
        If(gap.greaterThan(0.0), () => {
          tc.addAssign(gap.add(ds.mul(jitter.mul(0.7).add(0.3))));
        }).Else(() => {
          const f = field(p, s, true);
          If(f.total.greaterThan(1e-7), () => {
            const L = lightAt(p).toVar();       // épaisseurs optiques vers : soleil, ciel, boule de feu
            const od = max(L.x.sub(f.relief.mul(4.5)), 0.0).toVar();
            const sunT = exp(od.negate());
            const ms = exp(od.mul(-0.5)).mul(0.5).mul(msPhase[0])
              .add(exp(od.mul(-0.25)).mul(0.25).mul(msPhase[1]))
              .add(exp(od.mul(-0.125)).mul(0.125).mul(msPhase[2])).mul(0.75);
            // occlusion : matière au-dessus, et creux entre les lobes
            const ao = exp(L.y.mul(-0.55)).mul(0.75).add(0.25).mul(float(1.0).sub(f.crevice.mul(0.4)));
            const powder = float(1.0).sub(exp(f.total.mul(ds).mul(-2.0)).mul(0.6));

            const alb = mix(mix(capAlb, dustAlb, f.dust), vec3(0.95, 0.96, 1.0), f.wFrac);
            const hgt = clamp(p.y.div(max(U.capC.add(U.capMinor), 1.0)), 0.0, 1.0);
            const sky = mix(vec3(0.2, 0.25, 0.33), vec3(0.34, 0.45, 0.62), hgt).mul(ao)
              .add(vec3(0.2, 0.18, 0.15).mul(groundLit).mul(float(1.0).sub(hgt.mul(0.7))));

            // la boule de feu éclaire la fumée de l'intérieur, à travers la matière traversée
            const toC = p.sub(vec3(0.0, U.capC, 0.0));
            const glowFall = float(1.0).div(float(1.0).add(dot(toC, toC).div(U.capMinor.mul(U.capMinor).mul(1.5))));
            const glow = exp(L.z.mul(-0.22)).mul(0.75).add(0.25);
            const inner = vec3(1.0, 0.42, 0.12).mul(U.bright.mul(0.6).add(U.coreFade.mul(0.35))).mul(glowFall).mul(glow);
            // le brasier (gorge du chapeau et tige) éclaire par-dessous le chapeau, la poussière et la vapeur
            const under = float(1.0).sub(smoothstep(-0.75, 0.35, s.dy.div(U.capMinor)));
            const axis = s.r.div(U.capMajor.mul(0.75).add(U.capMinor.mul(0.5)));
            const lit = under.mul(float(1.5).div(axis.mul(axis).mul(1.6).add(1.0))).mul(dot(alb, vec3(1.0))).mul(mix(0.45, 0.75, f.dust))
              .mul(float(1.0).sub(f.stemHeat.add(f.crevice).mul(0.6))).mul(max(f.relief.mul(2.5).add(1.0), 0.2));

            // émission thermique
            const T = U.coreTemp.mul(float(0.45).add(f.heat.mul(0.55)));
            const hot = smoothstep(0.15, 0.9, f.heat);
            const emitI = U.bright.mul(pow(T.div(4200.0), 3.0)).add(U.coreFade.mul(3.2).mul(hot).mul(hot));
            const emit = blackbody(T).mul(emitI).mul(hot).mul(smoothstep(950.0, 2000.0, T)).toVar();
            // flammes : tige et fissures du chapeau, du rouge sombre au jaune selon la chaleur
            const flames = pow(f.stemHeat, 2.2).mul(6.0).add(pow(hot, 3.0).mul(f.crevice.mul(3.0).add(0.35)));
            const x = flames.add(lit).mul(U.fire);
            // réponse d'une pellicule : chaque couche sature à son tour, le rouge vire à l'orange puis au jaune
            emit.addAssign(vec3(1.0).sub(exp(vec3(2.2, 0.62, 0.08).mul(x).negate())).mul(U.gain));

            const radiance = alb.mul(sunCol.mul(sunT.mul(phase).add(ms)).mul(powder).add(sky).mul(mix(U.fill, float(1.0), f.dust)).add(inner)).add(emit);
            const stepT = exp(f.total.mul(ds).negate()).toVar();
            If(tHit.equal(0.0), () => { tHit.assign(tc); });
            acc.addAssign(radiance.mul(trans).mul(float(1.0).sub(stepT)));
            trans.mulAssign(stepT);
          });
          tc.addAssign(ds);
        });
      });

      const alpha = select(trans.lessThan(0.015), float(1.0), float(1.0).sub(trans));
      If(alpha.lessThan(0.003), () => { Discard(); });
      // perspective aérienne ; sortie prémultipliée pour le flou et la composition
      const haze = float(1.0).sub(exp(tHit.div(U.visibility).negate())).mul(0.85);
      const col = acc.mul(float(1.0).sub(haze)).add(U.hazeColor.mul(haze).mul(alpha));
      return vec4(col, alpha);
    });

    const mat = new THREE.MeshBasicNodeMaterial({
      transparent: false, depthWrite: false, depthTest: false, fog: false,
      side: THREE.BackSide, blending: THREE.NoBlending,
    });
    const out = march();
    mat.colorNode = out.rgb;
    mat.opacityNode = out.a;
    const geo = new THREE.CylinderGeometry(1, 1, 1, 48, 1, false);
    geo.translate(0, 0.5, 0);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.visible = false;
    this.volumeRoot.add(mesh);
    this.volume = mesh;
    this.volumeMat = mat;
  }

  // ---------- Éclairage précalculé ----------

  // Grille 64³ autour du nuage, rangée en 8×8 tranches dans une texture 2D (marche aussi en WebGL 2).
  // Recalculée à chaque image (une sur deux aux niveaux bas) : trois épaisseurs optiques (soleil, ciel, boule de feu) que le raymarching
  // relit en deux lectures, au lieu de réévaluer la densité trois fois à chaque pas.
  buildLightAtlas(windOffset, shapes, field) {
    const U = this.U, N = 64, T = 8;
    this.lightRT = new THREE.RenderTarget(N * T, N * T, { type: THREE.HalfFloatType, depthBuffer: false });
    const mat = new THREE.NodeMaterial();
    mat.depthTest = mat.depthWrite = false;
    mat.fragmentNode = Fn(() => {
      const g = uv().mul(N * T);
      const tile = floor(g.div(N));
      const cell = g.sub(tile.mul(N)).div(N).mul(2.0).sub(1.0);
      const y = tile.y.mul(T).add(tile.x).add(0.5).div(N).mul(U.grid.y);
      const p = vec3(cell.x.mul(U.grid.x), y, cell.y.mul(U.grid.x)).toVar();
      const world = p.add(windOffset(y)).toVar();
      const density = (q0) => {
        const q = q0.sub(windOffset(q0.y)).toVar();
        return field(q, shapes(q), false).total;
      };
      // pas croissants : précis près du point, jusqu'à l'ombre du chapeau sur la tige et le sol
      const toward = (dir, first, ratio, steps) => {
        const od = float(0.0).toVar(), len = U.capMinor.mul(first).toVar(), at = float(0.0).toVar();
        Loop({ start: 0, end: steps, type: 'int' }, () => {
          od.addAssign(density(world.add(dir.mul(at.add(len.mul(0.5))))).mul(len));
          at.addAssign(len);
          len.mulAssign(ratio);
        });
        return od;
      };
      const sun = toward(U.sunDir, 0.12, 1.6, 9);
      const sky = toward(vec3(0.0, 1.0, 0.0), 0.2, 1.9, 4);
      const toC = vec3(0.0, U.capC, 0.0).sub(p).toVar();
      const fire = float(0.0).toVar(), seg = length(toC).div(5.0);
      Loop({ start: 0, end: 4, type: 'int' }, ({ i }) => {
        const q = p.add(toC.mul(float(i).add(0.5).div(5.0))).toVar();
        fire.addAssign(field(q, shapes(q), false).total.mul(seg));
      });
      return vec4(min(vec3(sun, sky, fire), vec3(40.0)), 1.0);
    })();
    this.lightQuad = new THREE.QuadMesh(mat);

    const map = texture(this.lightRT.texture);
    return (p) => {
      const c = clamp(p.xz.div(U.grid.x).mul(0.5).add(0.5).mul(N), 0.5, N - 0.5).toVar();
      const h = clamp(p.y.div(U.grid.y).mul(N).sub(0.5), 0.0, N - 1).toVar();
      const slice = (k) => map.sample(c.add(vec2(k.mod(T), floor(k.div(T))).mul(N)).div(N * T)).level(0).xyz;
      const k0 = floor(h).toVar();
      return mix(slice(k0), slice(min(k0.add(1.0), N - 1)), h.sub(k0));
    };
  }

  // à appeler juste avant le rendu de l'image
  bakeLight(renderer) {
    if (!this.detonated || !this.volume.visible) return;
    if (this.bakeCount++ % this.lightEvery) return;
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(this.lightRT);
    this.lightQuad.render(renderer);
    renderer.setRenderTarget(previous);
  }

  // ---------- Onde de choc : coquille réfractive ----------

  buildShockShell() {
    this.S = { strength: uniform(0), white: uniform(0) };
    const S = this.S;
    const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false });
    const fres = pow(float(1.0).sub(abs(dot(normalView, positionViewDirection))), 6.0);
    const offset = normalView.xy.mul(fres).mul(S.strength);
    const bg = viewportSharedTexture(screenUV.add(offset)).rgb;
    mat.colorNode = bg.add(vec3(1.0, 0.97, 0.92).mul(fres).mul(S.white));
    mat.opacityNode = smoothstep(0.05, 0.6, fres);
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 96, 48), mat);
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;
    mesh.visible = false;
    this.group.add(mesh);
    this.shell = mesh;
  }

  // ---------- Voile au sol drapé sur le relief ----------

  buildGroundOverlay() {
    const RINGS = 90, SEG = 160;
    this.overlayDims = { RINGS, SEG };
    const count = (RINGS + 1) * (SEG + 1);
    const pos = new Float32Array(count * 3);
    const polar = new Float32Array(count * 2);
    const idx = [];
    for (let i = 0; i < RINGS; i++) for (let j = 0; j < SEG; j++) {
      const a = i * (SEG + 1) + j, b = a + 1, c = a + SEG + 1, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('polar', new THREE.BufferAttribute(polar, 2));
    // 1 = terre, 0 = eau (rempli par le masque de la couche « water ») : pas de feu sur la Seine
    geo.setAttribute('land', new THREE.BufferAttribute(new Float32Array(count).fill(1), 1));
    geo.setIndex(idx);

    const O = this.O = {
      rings: uniform(1), rFb: uniform(1), r20: uniform(1), r5: uniform(1), rTh: uniform(1), r1: uniform(1), rRad: uniform(1), outer: uniform(1),
      pulse: uniform(0),
    };
    const D = damage;
    const tex = this.noise;
    const shader = Fn(() => {
      const pr = attribute('polar', 'vec2');
      const land = attribute('land', 'float');
      const r = pr.x;
      const xy = pr.y;
      const lw = max(r.mul(0.0), O.outer.mul(0.004)).add(4.0);
      const ring = (R) => float(1.0).sub(smoothstep(lw.mul(0.5), lw, abs(r.sub(R))));
      const col = vec3(0.0).toVar();
      const alpha = float(0.0).toVar();

      // anneaux d'effets avant la détonation
      If(O.rings.greaterThan(0.5), () => {
        const rings = [
          [O.r1, vec3(0.22, 0.91, 0.56)], [O.rTh, vec3(0.96, 0.65, 0.14)], [O.r5, vec3(1.0, 0.42, 0.09)],
          [O.r20, vec3(1.0, 0.16, 0.22)], [O.rRad, vec3(0.71, 0.42, 1.0)], [O.rFb, vec3(1.0, 1.0, 1.0)],
        ];
        for (const [R, c] of rings) {
          const k = ring(R);
          col.assign(mix(col, c.mul(1.6), k));
          alpha.assign(max(alpha, k.mul(0.95)));
          const inside = float(1.0).sub(smoothstep(R.mul(0.995), R, r)).mul(0.07);
          col.assign(mix(col, c, inside.mul(float(1.0).sub(alpha))));
          alpha.assign(max(alpha, inside));
        }
        const pulse = float(1.0).sub(smoothstep(0.0, lw.mul(2.0), abs(r.sub(O.pulse.mul(O.outer)))));
        col.assign(mix(col, vec3(1.0, 0.8, 0.5).mul(2.0), pulse.mul(0.6)));
        alpha.assign(max(alpha, pulse.mul(0.5)));
      });

      If(D.active.greaterThan(0.5), () => {
        const t = D.time;
        // brûlure thermique (fluence ∝ 1/r²), progressive pendant l'impulsion
        const fluence = clamp(O.rTh.div(max(r, 1.0)).pow(2.0).sub(0.35), 0.0, 1.0);
        const burn = fluence.mul(smoothstep(0.0, 1.2, t)).mul(land.mul(0.85).add(0.15));
        const scorch = vec3(0.045, 0.035, 0.03);
        alpha.assign(burn.mul(0.82));
        col.assign(scorch);

        // sol incandescent sous la boule de feu
        const glowK = exp(r.div(O.rFb.mul(2.2)).pow(2.0).negate()).mul(D.glow);
        col.addAssign(vec3(3.0, 1.2, 0.35).mul(glowK));
        alpha.assign(max(alpha, clamp(glowK, 0.0, 1.0)));

        // incendies : taches vacillantes dans la zone thermique
        const ang = xy.mul(Math.PI * 2);
        const gx = cos(ang).mul(r), gz = sin(ang).mul(r);
        const n = texture3D(tex, vec3(gx.div(900.0), gz.div(900.0), t.mul(0.004))).level(0);
        const n2 = texture3D(tex, vec3(gz.div(260.0), gx.div(260.0), t.mul(0.011).add(0.5))).level(0);
        const fireZone = smoothstep(O.rTh.mul(1.05), O.rTh.mul(0.5), r).mul(smoothstep(O.rFb.mul(0.8), O.rFb.mul(1.6), r));
        const fires = smoothstep(0.62, 0.8, n.r.mul(0.6).add(n2.g.mul(0.4))).mul(fireZone).mul(smoothstep(1.5, 6.0, t)).mul(land);
        const flick = float(0.75).add(sin(t.mul(9.0).add(n2.b.mul(40.0))).mul(0.25));
        col.addAssign(vec3(4.0, 1.25, 0.3).mul(fires).mul(flick));
        alpha.assign(max(alpha, fires.mul(0.9)));

        // front de poussière qui suit l'onde de choc
        const behind = D.shockR.sub(r);
        const front = smoothstep(0.0, D.shockR.mul(0.01).add(10.0), behind).mul(exp(behind.div(D.shockR.mul(0.18).add(30.0)).negate()));
        const dustZone = smoothstep(O.r1.mul(1.3), O.r5, r);
        const dustA = front.mul(dustZone).mul(0.6);
        col.assign(mix(col, vec3(0.5, 0.44, 0.37), dustA));
        alpha.assign(max(alpha, dustA));

        // zone irradiée (rayonnement initial ≥ 500 rem, reçu au flash) : voile violet et bord en pointillés
        const radShow = smoothstep(0.0, 0.6, t);
        const radIn = float(1.0).sub(smoothstep(O.rRad.mul(0.985), O.rRad, r)).mul(radShow);
        const dash = step(0.45, fract(xy.mul(160.0)));
        const radEdge = ring(O.rRad).mul(dash).mul(radShow);
        const violet = vec3(0.71, 0.42, 1.0);
        col.assign(mix(col, violet, radIn.mul(0.22).mul(float(1.0).sub(alpha.mul(0.5)))));
        alpha.assign(max(alpha, radIn.mul(0.2)));
        col.assign(mix(col, violet.mul(1.7), radEdge));
        alpha.assign(max(alpha, radEdge.mul(0.9)));
      });

      If(alpha.lessThan(0.004), () => { Discard(); });
      return vec4(col, alpha);
    });
    // reçoit la perspective aérienne comme le terrain qu'il recouvre (sinon il se détache en anneau sombre)
    const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    const out = shader();
    mat.colorNode = out.rgb;
    mat.opacityNode = out.a;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    this.group.add(mesh);
    this.overlay = mesh;
  }

  // drape la grille polaire sur le relief chargé (en mètres, repère local)
  rebuildOverlayHeights() {
    if (!this.effects || this.lat === undefined) return;
    const { RINGS, SEG } = this.overlayDims;
    const outer = this.O.outer.value;
    const pos = this.overlay.geometry.attributes.position.array;
    const polar = this.overlay.geometry.attributes.polar.array;
    const P = new THREE.Vector3();
    const ll = new Float64Array((RINGS + 1) * (SEG + 1) * 2);
    for (let i = 0; i <= RINGS; i++) {
      const r = outer * Math.pow(i / RINGS, 1.6);
      for (let j = 0; j <= SEG; j++) {
        const a = (j / SEG) * Math.PI * 2;
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        P.copy(this.origin).addScaledVector(this.basis.e, x).addScaledVector(this.basis.s, z);
        const g = ecefToGeodetic(P.x, P.y, P.z);
        ll[2 * (i * (SEG + 1) + j)] = THREE.MathUtils.radToDeg(g.lon);
        ll[2 * (i * (SEG + 1) + j) + 1] = THREE.MathUtils.radToDeg(g.lat);
        const h = this.globe.groundHeight(g.lat, g.lon) + 3 + r * 0.0015;
        const E = new THREE.Vector3(...geodeticToEcef(g.lat, g.lon, h));
        const L = this.toLocal(E);
        const k = i * (SEG + 1) + j;
        pos[k * 3] = L.x; pos[k * 3 + 1] = L.y; pos[k * 3 + 2] = L.z;
        polar[k * 2] = r; polar[k * 2 + 1] = j / SEG;
      }
    }
    this.overlay.geometry.attributes.position.needsUpdate = true;
    this.overlay.geometry.attributes.polar.needsUpdate = true;
    this.overlay.geometry.computeBoundingSphere();
    this.requestOverlayLand(ll);
  }

  // masque terre/eau du voile au sol, demandé une fois par cible et par étendue
  async requestOverlayLand(ll) {
    const key = `${this.lat.toFixed(5)},${this.lon.toFixed(5)},${Math.round(this.O.outer.value)}`;
    if (this.landKey === key) return;
    this.landKey = key;
    try {
      const { land } = await this.globe.pool.run({ type: 'landmask', points: ll, ...this.gzTile() });
      if (this.landKey !== key) return;
      const a = this.overlay.geometry.attributes.land;
      for (let i = 0; i < land.length; i++) a.array[i] = land[i];
      a.needsUpdate = true;
    } catch { this.landKey = null; }
  }

  // ---------- Mise à jour par frame ----------

  update(t, camPos, camFwd, sunWorld, fog, camMatrix) {
    if (this.lat === undefined) return null;
    this.t = t;
    // re-drape périodique tant que les tuiles arrivent
    this.drapeTimer = (this.drapeTimer || 0) + 1;
    if (this.drapeTimer % 45 === 0) {
      const latR = THREE.MathUtils.degToRad(this.lat), lonR = THREE.MathUtils.degToRad(this.lon);
      const gh = this.globe.groundHeight(latR, lonR);
      if (Math.abs(gh - this.groundH) > 2) this.setTarget(this.lat, this.lon);
      else this.rebuildOverlayHeights();
      if (this.detonated && t < 90) this.fires.refreshHeights();
    }
    if (!this.detonated) {
      this.O.pulse.value = (performance.now() / 2600) % 1;
      damage.gz.value.copy(this.origin).sub(camPos);
      return null;
    }

    const e = this.effects;
    const s = this.state = explosionTimeline(e, t);
    const U = this.U;
    U.t.value = t; U.age.value = t; U.hob.value = s.hob;
    U.capC.value = s.capC; U.capMajor.value = s.capMajor; U.capMinor.value = s.capMinor; U.toroid.value = s.toroid;
    U.stemTop.value = s.stemTop; U.stemR.value = s.stemR; U.stemVis.value = s.stemTop > 5 ? s.stemFade : 0;
    U.drift.value.set(s.driftX, s.driftZ);
    U.driftC.value.set(s.driftCx, s.driftCz);
    U.dirty.value = e.burstMode === 'surface' ? 1 : 0;
    U.fade.value = s.fade;
    U.surgeR.value = Math.max(1, s.surgeR); U.surgeH.value = Math.max(1, s.surgeH); U.surgeDen.value = s.surgeDensity;
    U.wilson.value = s.wilson; U.wilsonR.value = Math.max(1, s.wilsonR);
    U.coreTemp.value = s.coreTemp; U.bright.value = s.brightness; U.coreFade.value = s.coreFade;
    U.roll.value = t / (0.35 * s.tau + 2);
    U.skin.value = s.skin;
    U.fire.value = s.fire;
    U.grid.value.set(Math.max(s.capMajor + s.capMinor * 1.7, s.stemR * 5), s.capC + s.capMinor * 1.7);
    // pente maximale du décalage du vent (Bézier : extrêmes au sol et au chapeau) → plus grand étirement
    const lean = 2 * Math.max(Math.hypot(s.driftCx, s.driftCz), Math.hypot(s.driftX - s.driftCx, s.driftZ - s.driftCz)) / Math.max(1, s.capC);
    U.shear.value = lean / 2 + Math.sqrt(1 + lean * lean / 4);

    // volume englobant
    const Rb = s.radiusBound, Hb = s.heightBound;
    U.extent.value.set(Rb, Hb, Rb);
    this.volume.matrix.copy(this.frame).multiply(new THREE.Matrix4().makeScale(Rb, Hb, Rb));
    this.volume.matrixWorldNeedsUpdate = true;
    U.camLocal.value.copy(this.toLocal(camPos));
    U.camFwd.value.set(camFwd.dot(this.basis.e), camFwd.dot(this.basis.u), camFwd.dot(this.basis.s));
    this.volumeRoot.position.copy(camPos).negate();
    this.volume.visible = !s.dissipated;

    // soleil dans le repère local
    U.sunDir.value.set(sunWorld.dot(this.basis.e), sunWorld.dot(this.basis.u), sunWorld.dot(this.basis.s)).normalize();
    // brume : même atmosphère exponentielle que le sol, densité prise entre la caméra et le cœur du nuage
    if (fog) {
      const hMid = Math.max(0, this.groundH + (U.camLocal.value.y + s.capC * 0.6) / 2);
      U.visibility.value = 1 / (fog.beta * Math.exp(-hMid / fog.H));
      U.hazeColor.value.copy(fog.color);
    } else U.visibility.value = 4e5;

    // coquille de choc (centrée sur le point d'éclatement)
    const shockR = s.shockRadiusM;
    const shellLife = Math.max(0, 1 - shockR / (e.radii.blast1PsiM * 2.2));
    this.shell.visible = this.refraction !== false && shellLife > 0.01 && t > 0.05;
    this.shell.matrix.copy(this.frame).multiply(new THREE.Matrix4().makeTranslation(0, s.hob, 0)).multiply(new THREE.Matrix4().makeScale(shockR, shockR, shockR));
    this.shell.matrixWorldNeedsUpdate = true;
    this.S.strength.value = 0.012 * shellLife;
    this.S.white.value = 0.03 * shellLife + s.wilson * 0.06;

    // lumière du flash
    const fbPos = new THREE.Vector3().copy(this.origin).addScaledVector(this.basis.u, s.capC);
    this.light.position.copy(fbPos);
    const flashLum = Math.max(0, s.brightness - 1.5 * s.coreFade) + 0.12 * s.coreFade + 2.5 * s.fire;
    this.light.intensity = flashLum * 2.2e6 * Math.pow(e.yieldKt / 15, 0.5);
    this.light.distance = Math.max(e.radii.thermalM, e.radii.blast1PsiM) * 2.5;
    this.light.color.setRGB(1, 0.75 + 0.2 * Math.min(1, s.coreTemp / 6000), 0.5 + 0.45 * Math.min(1, s.coreTemp / 7000));

    if (camMatrix) {
      this.fires.update(t, performance.now() / 1000, camMatrix, e);
      this.fallout.update(s, performance.now() / 1000, camMatrix);
    }

    // uniformes partagés (bâtiments, sol)
    damage.time.value = t;
    damage.shockR.value = shockR;
    damage.gz.value.copy(this.origin).sub(camPos);
    damage.up.value.copy(this.basis.u);
    damage.rFireball.value = e.radii.fireballM;
    damage.r20.value = e.radii.blast20PsiM;
    damage.r5.value = e.radii.blast5PsiM;
    damage.r1.value = e.radii.blast1PsiM;
    damage.rThermal.value = e.radii.thermalM;
    damage.glow.value = Math.min(4, Math.max(0, s.brightness - 1.5 * s.coreFade) * 0.5 + 1.5 * s.fire);

    return s;
  }
}
