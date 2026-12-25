import { pickRenderer, switchRenderer, watchDevice, markStarted, setBackend } from './gpuReport.js';
import * as THREE from 'three/webgpu';
import {
  positionView, normalize, cross, length, dot, clamp, pow, vec3, vec2, vec4, uniform, float, pass, screenUV, screenSize,
  fract, sin, mix, exp, abs, max, select, positionWorld, output, Fn, smoothstep, logarithmicDepthToViewZ,
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { Globe } from './globe.js';
import { EarthControls } from './controls.js';
import { A, B, geodeticToEcef, ecefToGeodetic } from './geo.js';
import { IMAGERY, TERRAIN, VECTOR } from './config.js';
import {
  HISTORICAL_DETONATIONS_BASE, WEAPON_PRESETS, OTHER_WEAPONS, ALL_WEAPONS, TARGET_CITIES, formatDistance, calculateNuclearEffects, overpressureAt,
} from './nuke/physics.js';
import { NuclearSoundEngine } from './nuke/sound.js';
import { Explosion } from './nuke/explosion.js';
import { CityLabels } from './labels.js';
import './style.css';

const $ = (s) => document.querySelector(s);
const d2r = THREE.MathUtils.degToRad, r2d = THREE.MathUtils.radToDeg;

// ---------- Rendu ----------

const canvas = $('#view');
// ?renderer=webgl ou le panneau Render pipeline forcent le moteur ; sinon WebGL 2 sur AMD (écran noir en WebGPU)
const renderer = new THREE.WebGPURenderer({ canvas, antialias: true, logarithmicDepthBuffer: true, forceWebGL: (await pickRenderer()) === 'webgl' });
// écran tactile (téléphone, tablette) : résolution plafonnée pour garder la fluidité et la batterie
const isTouch = window.matchMedia('(pointer: coarse)').matches;
renderer.setPixelRatio(Math.min(window.devicePixelRatio, isTouch ? 1.5 : 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.toneMapping = THREE.NeutralToneMapping;
renderer.toneMappingExposure = 1.0;
renderer.setClearColor(0x000000, 0);
await renderer.init();
const backend = renderer.backend.isWebGPUBackend ? 'WebGPU' : 'WebGL2';
setBackend(!!renderer.backend.isWebGPUBackend);
if (renderer.backend.isWebGPUBackend) watchDevice(renderer.backend.device);
$('#fx-backend').textContent = `${backend === 'WebGPU' ? 'WEBGPU' : 'WEBGL 2'} · HDR`;
$('#fx-renderer').value = backend === 'WebGPU' ? 'webgpu' : 'webgl';
$('#fx-renderer').onchange = (e) => switchRenderer(e.target.value);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x000000);
const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 1, 1e8);

const ambient = new THREE.AmbientLight(0xffffff, 0.42);
// sol plat ≈ 1,1 × l'imagerie en plein jour ; ambiance basse et soleil fort : versants très contrastés
const sun = new THREE.DirectionalLight(0xfff2e0, 1.5);
scene.add(ambient, sun, sun.target);

let stars;
{
  const n = 4000, pos = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const v = new THREE.Vector3().randomDirection().multiplyScalar(5e7);
    pos.set([v.x, v.y, v.z], i * 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  stars = new THREE.Points(g, new THREE.PointsMaterial({ color: 0xffffff, size: 1.4, sizeAttenuation: false, transparent: true, opacity: 0.8, fog: false }));
  scene.add(stars);
}

const globe = new Globe(scene, { imagery: 'sentinel' });
await globe.init();

// Atmosphère (halo analytique)
const R_ATM = A * 1.028;
const uCenter = uniform(new THREE.Vector3());
{
  const mat = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false });
  const dir = normalize(positionView);
  const d = dot(dir, uCenter).greaterThan(0).select(length(cross(dir, uCenter)), length(uCenter));
  const t = clamp(d.sub(B).div(R_ATM - B), 0, 1);
  const glow = pow(float(1).sub(t), 2.2);
  mat.colorNode = vec3(0.32, 0.58, 1.0).mul(glow).add(vec3(0.9, 0.95, 1.0).mul(pow(glow, 8).mul(0.35)));
  const shell = new THREE.Mesh(new THREE.SphereGeometry(R_ATM, 160, 80), mat);
  shell.scale.set(1, 1, B / A);
  shell.frustumCulled = false;
  shell.renderOrder = -1;
  globe.group.add(shell);
}
// Perspective aérienne : atmosphère exponentielle (hauteur d'échelle 8 km). L'épaisseur optique se calcule
// pour chaque pixel entre la caméra et le point vu ; le bleu s'éteint plus vite que le rouge, et un halo
// s'ajoute du côté du soleil. Le même modèle règle la brume du champignon (voir explosion.update).
const haze = {
  beta: 1.2e-5, H: 8000,            // extinction au niveau de la mer (1/m) : ~80 km de visibilité, ~0,1 à la verticale
  // gris-bleu peu lumineux : les aérosols blanchissent la brume, et le sol éclairé reste plus clair qu'elle
  color: new THREE.Color().setRGB(0.24, 0.32, 0.45, THREE.LinearSRGBColorSpace),
};
const uHazeCam = uniform(new THREE.Vector3());
const uHazeCamH = uniform(0);
const uHazeSun = uniform(new THREE.Vector3(0, 1, 0));
const uHazeColor = uniform(haze.color);
scene.fogNode = Fn(() => {
  const p = positionWorld;                       // origine flottante : la caméra est en (0,0,0)
  const d = length(p);
  const r0 = length(uHazeCam).sub(uHazeCamH);    // rayon terrestre local sous la caméra
  const hc = max(uHazeCamH, 0.0);
  const hf = max(length(uHazeCam.add(p)).sub(r0), 0.0);
  const ec = exp(hc.div(-haze.H)), ef = exp(hf.div(-haze.H));
  const dh = hc.sub(hf);
  // densité moyenne le long du segment (intégrale exacte d'une atmosphère exponentielle)
  const avg = select(abs(dh).greaterThan(30.0), ef.sub(ec).mul(haze.H).div(dh), exp(hc.add(hf).div(-2 * haze.H)));
  const tau = d.mul(avg).mul(haze.beta);
  const ext = exp(vec3(0.78, 0.92, 1.15).mul(tau).negate());
  const sunGlow = pow(max(dot(p.div(max(d, 1.0)), uHazeSun), 0.0), 6.0).mul(0.8).add(1.0);
  // brume proche gris-bleu ; très épaisse, elle rejoint la couleur du ciel à l'horizon
  const inscatter = mix(uHazeColor, vec3(0.3, 0.48, 0.75), vec3(1.0).sub(ext)).mul(sunGlow);
  return vec4(output.rgb.mul(ext).add(inscatter.mul(vec3(1.0).sub(ext))), output.a);
})();

// ---------- Niveaux de qualité ----------
// Chaque niveau règle : résolution max, résolution et nombre de pas du nuage,
// bloom, réfraction de l'onde de choc, finesse des tuiles et portée des bâtiments 3D.
const QUALITY = {
  low: { label: 'Low', dpr: 1, vol: 0.4, steps: 40, bloom: false, refraction: false, sse: 2.0, buildings: 2500, fires: 90, flakes: 300 },
  medium: { label: 'Medium', dpr: 1.25, vol: 0.54, steps: 52, bloom: true, refraction: true, sse: 1.5, buildings: 4500, fires: 160, flakes: 600 },
  high: { label: 'High', dpr: 1.5, vol: 0.7, steps: 64, bloom: true, refraction: true, sse: 1.25, buildings: 7000, fires: 250, flakes: 900 },
  ultra: { label: 'Ultra', dpr: 2, vol: 0.85, steps: 80, bloom: true, refraction: true, sse: 1.1, buildings: 9000, fires: 360, flakes: 1400 },
};
const TIERS = ['low', 'medium', 'high', 'ultra'];
// point de départ prudent selon la machine ; le niveau s'ajuste ensuite à la fluidité mesurée
const weakDevice = backend !== 'WebGPU' || (navigator.hardwareConcurrency || 8) <= 4 || (navigator.deviceMemory || 8) <= 4;
const quality = {
  auto: true,
  tier: weakDevice ? 'medium' : 'high',
  ceiling: isTouch ? 'high' : 'ultra',
};

// Post-traitement :
//  1. scène principale ; 2. nuage volumétrique à demi-résolution (masqué par la profondeur de la scène),
//     flouté puis composé ; 3. bloom HDR ; 4. grain / vignette « pellicule »
const pipeline = new THREE.RenderPipeline(renderer);
const scenePass = pass(scene, camera, { samples: weakDevice ? 0 : 4 });
const sceneColor = scenePass.getTextureNode('output');
const volumeScene = new THREE.Scene();
const volumePass = pass(volumeScene, camera, { samples: 0 });
const uVolScale = uniform(0.6);
volumePass.setResolutionScale(0.6);

const explosion = new Explosion(globe, { volumeScene, sceneDepth: scenePass.getTextureNode('depth') });
const controls = new EarthControls(canvas, camera, globe);
const labels = new CityLabels(globe, camera, $('#city-labels'), { max: isTouch ? 22 : 45 });
const sound = new NuclearSoundEngine();

// flou gaussien 3×3 sur la passe du nuage (rayon : 1 texel de la basse résolution) :
// efface le bruit d'échantillonnage du raymarching sans brouiller les volutes
const volTex = volumePass.getTextureNode('output');
const px = vec2(1.0).div(screenSize.mul(uVolScale));
const tap = (dx, dy, w) => volTex.sample(screenUV.add(px.mul(vec2(dx, dy)))).mul(w);
// lueur du brasier dans l'air, derrière le nuage : ellipse étalée le long de l'horizon (position et taille à l'écran)
const uGlowPos = uniform(new THREE.Vector2());
const uGlowSize = uniform(new THREE.Vector2(1, 1));
const uGlow = uniform(0);
const glowD = length(screenUV.sub(uGlowPos).div(uGlowSize));
// l'air ne luit que sur la distance vue : rien devant un immeuble proche, tout au niveau du brasier
const uGlowDepth = uniform(new THREE.Vector3(1, 1, 1)); // near, far, distance du brasier
const seenK = logarithmicDepthToViewZ(scenePass.getTextureNode('depth').sample(screenUV).r, uGlowDepth.x, uGlowDepth.y).negate().div(uGlowDepth.z);
const airGlowK = exp(glowD.mul(-2.4)).mul(uGlow).mul(smoothstep(0.05, 1.0, seenK)).toVar();
const airGlow = mix(vec3(1.0, 0.24, 0.03), vec3(1.0, 0.55, 0.14), exp(glowD.mul(-1.8))).mul(explosion.U.gain);
const volume = tap(0, 0, 0.25)
  .add(tap(1, 0, 0.125)).add(tap(-1, 0, 0.125)).add(tap(0, 1, 0.125)).add(tap(0, -1, 0.125))
  .add(tap(1, 1, 0.0625)).add(tap(-1, 1, 0.0625)).add(tap(1, -1, 0.0625)).add(tap(-1, -1, 0.0625));
const composite = sceneColor.rgb.mul(float(1).sub(volume.a)).add(volume.rgb);
const bloomPass = bloom(composite, 0.55, 0.55, 0.95);
const uFilm = uniform(1);
const uTime = uniform(0);
const uFlashTint = uniform(0);
// deux sorties : avec et sans bloom (sans bloom, ses 5 passes de flou ne sont plus calculées du tout)
function finalOutput(withBloom) {
  const uv = screenUV;
  const grain = fract(sin(uv.x.mul(12.9898).add(uv.y.mul(78.233)).add(uTime.mul(17.13))).mul(43758.5453)).sub(0.5);
  const vig = float(1).sub(pow(length(uv.sub(0.5)).mul(1.25), 2.4).mul(0.3));
  // la lueur remplace la lumière du ciel au lieu de s'y ajouter (bleu + orange = mauve), et reste hors du bloom
  const glow = airGlowK.mul(float(1).sub(volume.a));
  const lit = sceneColor.rgb.mul(float(1).sub(volume.a)).mul(float(1).sub(glow)).add(airGlow.mul(glow)).add(volume.rgb);
  let col = withBloom ? lit.add(bloomPass.rgb) : lit;
  col = col.mul(mix(float(1), vig, uFilm)).add(grain.mul(0.012).mul(uFilm));
  // la caméra sature : le flash blanchit l'image
  return mix(col, vec3(1.6, 1.45, 1.25), uFlashTint);
}
const outputs = { bloom: finalOutput(true), plain: finalOutput(false) };
let userBloom = true;
function setBloom(on) {
  const node = on ? outputs.bloom : outputs.plain;
  if (pipeline.outputNode !== node) { pipeline.outputNode = node; pipeline.needsUpdate = true; }
}
setBloom(true);

// ---------- État de l'application ----------

// cible de départ : la grande ville du fuseau horaire du visiteur (sans réseau ni autorisation),
// sinon une des 10 villes les plus connues tirée au hasard
const START_CAPITALS = ['Paris', 'London', 'New York', 'Moscow', 'Tokyo', 'Beijing', 'Rome', 'Los Angeles', 'Dubai', 'Sydney'];
// fuseaux sans ville homonyme dans la table : la ville du pays, sinon la plus proche
const TZ_ALIASES = Object.fromEntries(Object.entries({
  Moscow: 'Europe/Kaliningrad Europe/Samara Europe/Volgograd Europe/Saratov Europe/Ulyanovsk Europe/Astrakhan Europe/Kirov '
    + 'Asia/Yekaterinburg Asia/Omsk Asia/Novosibirsk Asia/Barnaul Asia/Tomsk Asia/Novokuznetsk Asia/Krasnoyarsk Asia/Irkutsk '
    + 'Asia/Chita Asia/Yakutsk Asia/Khandyga Asia/Vladivostok Asia/Ust-Nera Asia/Magadan Asia/Sakhalin Asia/Srednekolymsk '
    + 'Asia/Kamchatka Asia/Anadyr Europe/Helsinki Europe/Tallinn',
  Kyiv: 'Europe/Kiev Europe/Zaporozhye Europe/Uzhgorod',
  Warsaw: 'Europe/Minsk Europe/Vilnius Europe/Riga',
  Berlin: 'Europe/Prague Europe/Copenhagen Europe/Oslo Europe/Stockholm',
  Vienna: 'Europe/Budapest Europe/Bratislava Europe/Ljubljana Europe/Zagreb',
  Istanbul: 'Europe/Athens Europe/Sofia Europe/Bucharest',
  Madrid: 'Europe/Lisbon', London: 'Europe/Dublin', Geneva: 'Europe/Zurich', Brussels: 'Europe/Luxembourg', Nice: 'Europe/Monaco',
  Chicago: 'America/Detroit America/Indiana/Indianapolis America/Kentucky/Louisville America/Winnipeg',
  'Los Angeles': 'America/Phoenix America/Denver America/Boise America/Tijuana',
  'San Francisco': 'America/Vancouver America/Anchorage Pacific/Honolulu',
  'New York': 'America/Toronto America/Montreal',
  'São Paulo': 'America/Argentina/Buenos_Aires America/Montevideo',
  Beijing: 'Asia/Shanghai Asia/Chongqing Asia/Harbin Asia/Urumqi Asia/Hong_Kong Asia/Macau',
  Mumbai: 'Asia/Kolkata Asia/Calcutta', Dubai: 'Asia/Riyadh Asia/Qatar Asia/Bahrain Asia/Muscat',
  Sydney: 'Australia/Canberra Australia/Melbourne Australia/Brisbane Australia/Adelaide Australia/Hobart',
}).flatMap(([city, zones]) => zones.split(' ').map((z) => [z, city])));
const norm = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const cityByName = (name) => TARGET_CITIES.find((c) => norm(c.name).startsWith(norm(name) + ','));
const startCity = (() => {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const local = cityByName(TZ_ALIASES[tz] || tz.split('/').pop().replace(/_/g, ' '));
    if (local) return local;
  } catch { /* fuseau indisponible */ }
  return cityByName(START_CAPITALS[Math.floor(Math.random() * START_CAPITALS.length)]) || TARGET_CITIES[0];
})();

const state = {
  presetId: 'little-boy',
  yieldKt: 15,
  burst: 'airburst',
  lat: startCity.lat, lon: startCity.lon, targetName: startCity.name.toUpperCase(),
  view: 'globe',
  strikes: 0, deaths: 0, injured: 0,
  effects: null,
  armed: false, detonated: false, t: 0, speedMode: 'auto', paused: false,
  arrived: false, tracking: false,
  wind: null, // null = vent local ; sinon { fromDeg, speedKmh }
  shake: 0, glare: 0, autoFactor: 1,
};
try {
  const saved = JSON.parse(localStorage.getItem('groundzero_globe_stats') || 'null');
  if (saved) Object.assign(state, { strikes: saved.strikes ?? 0, deaths: saved.deaths ?? 0, injured: saved.injured ?? 0 });
} catch { /* stockage indisponible */ }
const saveStats = () => {
  try { localStorage.setItem('groundzero_globe_stats', JSON.stringify({ strikes: state.strikes, deaths: state.deaths, injured: state.injured })); } catch { /* ignore */ }
};

// ---------- Accessibilité ----------

// annonces ponctuelles pour lecteurs d'écran (zone role=status, hors de l'affichage)
let announceTimer = null;
function announce(text) {
  const el = $('#sr-live');
  el.textContent = '';
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => { el.textContent = text; }, 60);
}
// « réduire les animations » : pas de tremblement, flash adouci
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

// ---------- Compteur mondial (service /api du serveur ; repli local si indisponible) ----------

const API = `${import.meta.env.BASE_URL}api/`;
state.global = null; // { strikes, deaths, injured } partagés par tous les visiteurs

function renderCounter() {
  const g = state.global;
  // 2 058 essais et emplois réels + les frappes simulées sur ce site (ou les tiennes hors ligne)
  $('#global-counter-value').textContent = fmt(HISTORICAL_DETONATIONS_BASE + (g ? g.strikes : state.strikes));
  $('#counter-detail').textContent = g
    ? `simulated here: ${fmt(g.strikes)} · yours: ${fmt(state.strikes)}`
    : `your strikes: ${fmt(state.strikes)}`;
  $('#global-deaths-count').textContent = fmt(g ? g.deaths : state.deaths);
  $('#global-injured-count').textContent = fmt(g ? g.injured : state.injured);
}

function acceptStats(d) {
  if (d && Number.isFinite(d.strikes)) { state.global = { strikes: d.strikes, deaths: d.deaths, injured: d.injured }; renderCounter(); }
  if (d && Array.isArray(d.recent)) renderWorldStats(d);
}

// statistiques de tous les visiteurs : armes et villes les plus frappées, dernières frappes
const fmtYield = (kt) => (kt < 1 ? `${Math.round(kt * 1000)} t` : kt < 1000 ? `${+kt.toPrecision(3)} kt` : `${+(kt / 1000).toPrecision(3)} Mt`);
const weaponName = (id) => ALL_WEAPONS.find((w) => w.id === id)?.name ?? 'CUSTOM';
function timeAgo(t) {
  const s = Math.max(0, Date.now() / 1000 - t);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : `${Math.floor(s / 86400)} d ago`;
}
function fillList(el, rows) {
  el.replaceChildren(...rows.map(([label, value]) => {
    const li = document.createElement('li');
    const a = document.createElement('span');
    a.textContent = label;
    const b = document.createElement('span');
    b.className = 'ws-val';
    b.textContent = value;
    li.append(a, b);
    return li;
  }));
}
function renderWorldStats(d) {
  const box = $('#world-stats');
  box.classList.toggle('hidden', !d.recent.length);
  fillList($('#ws-weapons'), (d.topWeapons || []).map(([id, n]) => [weaponName(id), fmt(n)]));
  fillList($('#ws-cities'), (d.topCities || []).map(([city, n]) => [city.split(',')[0], fmt(n)]));
  fillList($('#ws-recent'), d.recent.map((r) => [
    `${r.weapon === 'custom' ? fmtYield(r.yieldKt) : weaponName(r.weapon)} → ${r.city ? r.city.split(',')[0] : fmtCoords(r.lat, r.lon)}`,
    timeAgo(r.t),
  ]));
}

async function fetchStats() {
  try {
    const r = await fetch(`${API}stats`, { cache: 'no-store' });
    if (r.ok) acceptStats(await r.json());
  } catch { /* hors ligne : compteur local */ }
}

// le serveur recalcule lui-même les victimes : on n'envoie que la puissance, la position, le type d'explosion et l'arme
async function postStrike(e) {
  try {
    const r = await fetch(`${API}strike`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ yieldKt: state.yieldKt, lat: state.lat, lon: state.lon, burst: state.burst, weapon: state.presetId || 'custom' }),
    });
    if (r.ok || r.status === 429) acceptStats(await r.json());
  } catch {
    // service injoignable : on ajoute la frappe localement pour ne pas figer l'affichage
    if (state.global) {
      state.global.strikes++; state.global.deaths += e.casualties.deaths; state.global.injured += e.casualties.injured;
      renderCounter();
    }
  }
}

fetchStats();
setInterval(() => { if (!document.hidden) fetchStats(); }, 30000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) fetchStats(); });

// ---------- HUD ----------

const fmt = (n) => Math.round(n).toLocaleString('en-US');
const sliderToYield = (v) => Math.pow(10, -2 + (Number(v) / 1000) * 7);
const yieldToSlider = (y) => Math.round(((Math.log10(Math.max(0.01, Math.min(1e5, y))) + 2) / 7) * 1000);
const fmtCoords = (lat, lon) => `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? 'N' : 'S'} / ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? 'E' : 'W'}`;

function refresh() {
  const e = state.effects = calculateNuclearEffects(state.yieldKt, state.lat, state.lon, state.burst, state.wind);
  const preset = ALL_WEAPONS.find((p) => p.id === state.presetId);
  $('#report-weapon-title').textContent = `${preset ? preset.name : 'CUSTOM WARHEAD'} — ${e.yieldFormatted}`;
  const loc = state.targetName || e.casualties.cityName;
  const coords = fmtCoords(state.lat, state.lon);
  $('#report-coords-line').textContent = `${loc ? `${loc} (${coords})` : coords} · cloud top ${e.cloudTopKm} km`;
  $('#radius-1psi').textContent = e.formattedRadii.blast1Psi;
  $('#radius-thermal').textContent = e.formattedRadii.thermal;
  $('#radius-5psi').textContent = e.formattedRadii.blast5Psi;
  $('#radius-20psi').textContent = e.formattedRadii.blast20Psi;
  $('#radius-fireball').textContent = e.formattedRadii.fireball;
  $('#radius-radiation').textContent = e.formattedRadii.radiation500Rem;
  $('#radius-fallout').textContent = e.fallout.active ? e.formattedRadii.fallout : 'minimal';
  $('#fallout-desc').textContent = e.fallout.active
    ? 'Downwind plume, dose rate 1 h after the blast — shelter or evacuate'
    : 'Airburst: almost no soil lofted — try SURFACE';
  $('#fallout-legend').classList.toggle('hidden', !e.fallout.active);
  $('#report-deaths').textContent = fmt(e.casualties.deaths);
  $('#report-injured').textContent = fmt(e.casualties.injured);
  $('#report-density').textContent = `density: ${e.casualties.densityLabel} — simplified model`;
  $('#yield-slider-readout').textContent = e.yieldFormatted;
  $('#yield-log-slider').setAttribute('aria-valuetext', e.yieldFormatted.replace(' kt', ' kilotons').replace(' Mt', ' megatons').replace(' t', ' tons'));
  $('#yield-log-slider').value = String(yieldToSlider(state.yieldKt));
  $('#target-status-title').textContent = loc ? `TARGET: ${loc.toUpperCase()}` : 'TARGET LOCKED';
  $('#target-status-sub').textContent = `${coords} · ${state.view === 'globe' ? 'click to dive' : 'click the ground to retarget'}`;
  renderWind(e.wind);
  renderCounter();
  if (!state.detonated) {
    explosion.setTarget(state.lat, state.lon);
    explosion.setEffects(e);
  }
  return e;
}

function selectWeapon(p) {
  sound.playClick(1100);
  state.presetId = p.id;
  state.yieldKt = p.yieldKt;
  state.burst = p.defaultBurst;
  document.querySelectorAll('.burst-btn').forEach((x) => x.classList.toggle('active', x.dataset.burst === state.burst));
  markPresets();
  if (state.detonated) resetSim();
  refresh();
  if (state.view !== 'globe') setView(state.view);
}

// carte active ; la carte OTHERS affiche l'arme choisie dans sa liste
function markPresets() {
  document.querySelectorAll('.preset-card:not(.preset-more)').forEach((x) => {
    const on = x.dataset.id === state.presetId;
    x.classList.toggle('active', on);
    x.setAttribute('aria-pressed', String(on));
  });
  const other = OTHER_WEAPONS.find((w) => w.id === state.presetId);
  const more = $('#preset-more');
  more.classList.toggle('active', !!other);
  more.querySelector('.preset-name').textContent = other ? `${other.name} ▾` : 'OTHERS ▾';
  more.querySelector('.preset-sub').textContent = other ? other.subtitle : `${OTHER_WEAPONS.length} more weapons`;
  document.querySelectorAll('.weapon-option').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.id === state.presetId)));
}

function presetCard(p) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'preset-card';
  b.dataset.id = p.id;
  b.title = p.note;
  b.innerHTML = `<span class="preset-name">${p.name}</span><span class="preset-sub">${p.subtitle}</span>`;
  b.onclick = () => selectWeapon(p);
  return b;
}

function initPresets() {
  const box = $('#preset-buttons-container');
  box.innerHTML = '';
  WEAPON_PRESETS.forEach((p) => box.appendChild(presetCard(p)));

  // carte « OTHERS » : liste des autres armes et essais, par pays
  const more = document.createElement('button');
  more.type = 'button';
  more.id = 'preset-more';
  more.className = 'preset-card preset-more';
  more.setAttribute('aria-haspopup', 'true');
  more.setAttribute('aria-expanded', 'false');
  more.setAttribute('aria-controls', 'weapon-menu');
  more.innerHTML = '<span class="preset-name"></span><span class="preset-sub"></span>';
  box.appendChild(more);

  const menu = $('#weapon-menu');
  menu.innerHTML = '';
  for (const country of [...new Set(OTHER_WEAPONS.map((w) => w.country))]) {
    const h = document.createElement('p');
    h.className = 'weapon-group';
    h.textContent = country;
    menu.appendChild(h);
    for (const w of OTHER_WEAPONS.filter((x) => x.country === country)) {
      const o = document.createElement('button');
      o.type = 'button';
      o.className = 'weapon-option';
      o.dataset.id = w.id;
      o.innerHTML = `<span class="wo-name">${w.name}</span><span class="wo-sub">${w.subtitle}</span><span class="wo-note">${w.note}</span>`;
      o.onclick = () => { closeWeaponMenu(true); selectWeapon(w); };
      menu.appendChild(o);
    }
  }
  const open = () => {
    menu.classList.remove('hidden');
    more.setAttribute('aria-expanded', 'true');
    (menu.querySelector('.weapon-option[aria-pressed="true"]') || menu.querySelector('.weapon-option')).focus();
  };
  more.onclick = () => { sound.playClick(1000); if (menu.classList.contains('hidden')) open(); else closeWeaponMenu(true); };
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('.weapon-option')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); closeWeaponMenu(true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); items[Math.min(items.length - 1, i + 1)].focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[Math.max(0, i - 1)].focus(); }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.classList.contains('hidden') && !e.target.closest('#weapon-menu, #preset-more')) closeWeaponMenu(false);
  });
  markPresets();
}

// ---------- Vent ----------

const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
const compassName = (deg) => COMPASS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];

function renderWind(w) {
  const from = Math.round(w.fromDeg), speed = Math.round(w.speedKmh);
  const auto = !state.wind;
  $('#wind-mode').textContent = auto ? 'AUTO' : 'SET';
  $('#wind-readout').textContent = `from ${compassName(from)} · ${speed} km/h`;
  // la flèche montre où le vent pousse (sous le vent)
  for (const a of [$('#wind-arrow'), $('#wind-rose-arrow')]) a.style.transform = `rotate(${from + 180}deg)`;
  $('#wind-auto').setAttribute('aria-pressed', String(auto));
  document.querySelectorAll('.wind-dir').forEach((b) => b.setAttribute('aria-pressed', String(!auto && Number(b.dataset.from) === state.wind.fromDeg)));
  $('#wind-speed').value = String(Math.round(speed / 5) * 5);
  $('#wind-speed-readout').textContent = `${speed} km/h`;
  $('#wind-speed').setAttribute('aria-valuetext', `${speed} kilometres per hour`);
}

function setWind(w) {
  state.wind = w;
  if (state.detonated) resetSim();
  refresh();
}

{
  const btn = $('#wind-btn'), menu = $('#wind-menu');
  const close = (refocus) => { menu.classList.add('hidden'); btn.setAttribute('aria-expanded', 'false'); if (refocus) btn.focus(); };
  btn.onclick = () => {
    sound.playClick(1000);
    if (menu.classList.contains('hidden')) { menu.classList.remove('hidden'); btn.setAttribute('aria-expanded', 'true'); $('#wind-auto').focus(); }
    else close(true);
  };
  $('#wind-auto').onclick = () => { sound.playClick(1200); setWind(null); };
  document.querySelectorAll('.wind-dir').forEach((b) => {
    b.onclick = () => {
      sound.playClick(1100);
      setWind({ fromDeg: Number(b.dataset.from), speedKmh: state.wind?.speedKmh ?? Math.round(state.effects.wind.speedKmh) });
    };
  });
  $('#wind-speed').addEventListener('input', (e) => {
    const from = state.wind?.fromDeg ?? Math.round(state.effects.wind.fromDeg / 45) * 45 % 360;
    setWind({ fromDeg: from, speedKmh: Number(e.target.value) });
  });
  menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); close(true); } });
  document.addEventListener('pointerdown', (e) => {
    if (!menu.classList.contains('hidden') && !e.target.closest('#wind-menu, #wind-btn')) close(false);
  });
}

function closeWeaponMenu(refocus) {
  $('#weapon-menu').classList.add('hidden');
  $('#preset-more').setAttribute('aria-expanded', 'false');
  if (refocus) $('#preset-more').focus();
}

$('#yield-log-slider').addEventListener('input', (e) => {
  state.yieldKt = sliderToYield(e.target.value);
  state.presetId = null;
  markPresets();
  if (state.detonated) resetSim();
  refresh();
});

document.querySelectorAll('.burst-btn').forEach((btn) => {
  btn.onclick = () => {
    sound.playClick(950);
    state.burst = btn.dataset.burst;
    document.querySelectorAll('.burst-btn').forEach((b) => b.classList.toggle('active', b === btn));
    if (state.detonated) resetSim();
    refresh();
  };
});

// ---------- Cibles et recherche ----------

function setTarget(lat, lon, name = null, { fly = true } = {}) {
  if (state.detonated) resetSim();
  $('#shockwave-alert').classList.add('hidden');
  sound.playTargetLock();
  state.lat = lat; state.lon = lon; state.targetName = name;
  refresh();
  lockTargetMarker();
  announce(`Target set: ${name || fmtCoords(lat, lon)}.`);
  if (!name) reverseGeocode(lat, lon);
  if (fly) setView(state.view);
}

let reverseTimer = null;
function reverseGeocode(lat, lon) {
  clearTimeout(reverseTimer);
  reverseTimer = setTimeout(async () => {
    try {
      const r = await fetch(`https://photon.komoot.io/reverse?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}&lang=en`);
      const p = (await r.json()).features?.[0]?.properties;
      if (!p) return;
      const place = p.city || p.town || p.village || p.county || p.state || p.name;
      if (place && Math.abs(state.lat - lat) < 1e-6) {
        const label = `${place}${p.country ? `, ${p.country}` : ''}`;
        state.targetName = label.toUpperCase();
        $('#city-search-input').value = label;
        refresh();
      }
    } catch { /* hors ligne */ }
  }, 250);
}

const elSearch = $('#city-search-input'), elDrop = $('#city-dropdown');
function renderDropdown(filter = '') {
  const q = filter.trim().toLowerCase();
  elDrop.innerHTML = '';
  for (const c of TARGET_CITIES.filter((c) => !q || c.name.toLowerCase().includes(q))) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'city-option';
    row.innerHTML = `<span>⌖ ${c.name}</span><span class="city-option-meta">${c.density.toLocaleString('en-US')}/km²</span>`;
    row.onclick = () => { closeDropdown(); elSearch.value = c.name; setTarget(c.lat, c.lon, c.name.toUpperCase()); };
    elDrop.appendChild(row);
  }
  if (q.length > 2) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'city-option';
    row.innerHTML = '<span></span><span class="city-option-meta">Photon / OSM</span>';
    row.firstChild.textContent = `🌐 Search "${filter}" worldwide (Enter)`;
    row.onclick = () => { closeDropdown(); geocode(filter); };
    elDrop.appendChild(row);
  }
}
async function geocode(raw) {
  raw = raw.trim();
  if (!raw) return;
  const m = raw.match(/^(-?\d+(\.\d+)?)\s*,\s*(-?\d+(\.\d+)?)$/);
  if (m) return setTarget(parseFloat(m[1]), parseFloat(m[3]));
  const local = TARGET_CITIES.find((c) => c.name.toLowerCase().includes(raw.toLowerCase()));
  if (local) return setTarget(local.lat, local.lon, local.name.toUpperCase());
  try {
    const r = await fetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(raw)}&limit=1&lang=en`);
    const f = (await r.json()).features?.[0];
    if (!f) return;
    const [lon, lat] = f.geometry.coordinates;
    const p = f.properties;
    setTarget(lat, lon, [p.name, p.country].filter(Boolean).join(', ').toUpperCase());
  } catch { /* hors ligne */ }
}
function openDropdown(filter) {
  renderDropdown(filter);
  elDrop.classList.remove('hidden');
  elSearch.setAttribute('aria-expanded', 'true');
  $('#city-presets-toggle').setAttribute('aria-expanded', 'true');
}
function closeDropdown() {
  elDrop.classList.add('hidden');
  elSearch.setAttribute('aria-expanded', 'false');
  $('#city-presets-toggle').setAttribute('aria-expanded', 'false');
}
elSearch.addEventListener('focus', () => openDropdown(elSearch.value));
elSearch.addEventListener('input', () => openDropdown(elSearch.value));
elSearch.addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Enter') { closeDropdown(); geocode(elSearch.value); }
  if (e.key === 'Escape') { closeDropdown(); }
  if (e.key === 'ArrowDown') { e.preventDefault(); elDrop.querySelector('.city-option')?.focus(); }
});
// flèches haut/bas dans la liste, Échap pour revenir au champ
elDrop.addEventListener('keydown', (e) => {
  e.stopPropagation();
  const items = [...elDrop.querySelectorAll('.city-option')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[Math.min(items.length - 1, i + 1)]?.focus(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); (i <= 0 ? elSearch : items[i - 1]).focus(); }
  if (e.key === 'Escape') { closeDropdown(); elSearch.focus(); }
});
$('#city-presets-toggle').onclick = () => {
  if (elDrop.classList.contains('hidden')) openDropdown(''); else closeDropdown();
};
document.addEventListener('click', (e) => { if (!e.target.closest('.target-bar')) closeDropdown(); });
document.addEventListener('focusin', (e) => { if (!e.target.closest('.target-bar')) closeDropdown(); });

// pendant une frappe un clic ne doit pas l'interrompre ; une fois terminée, il choisit la cible suivante
const simRunning = () => state.armed || (state.detonated && state.t < simEnd());
controls.onClick = (lat, lon) => {
  if (simRunning()) return;
  setTarget(lat, lon, null, { fly: false });
};
controls.onUserInput = () => { state.tracking = false; };
controls.onKeyTarget = () => {
  if (simRunning()) return;
  const c = controls.desired;
  setTarget(r2d(c.lat), r2d(c.lon), null, { fly: false });
};

// ---------- Modes caméra ----------

// observateur fixe : distance horizontale D, hauteur hc, point visé à `aim` au-dessus du point zéro
function cinemaPose(kind) {
  const e = state.effects;
  const r = e.radii;
  const Htop = e.cloudTopKm * 1000;
  if (kind === 'street') return { D: r.blast5PsiM * 1.75, hc: 1.8, aim: Math.max(e.optimalHobMeters * 0.8, 120) };
  // spectateur aérien : en hélicoptère, à ~1/3 de la hauteur finale du nuage, il domine la ville
  return { D: Math.max(r.blast1PsiM * 1.35, Htop * 1.55), hc: Math.max(1200, Htop * 0.32), aim: Math.max(e.optimalHobMeters, 250) };
}

function poseFor(D, hc, aim) {
  const dz = hc - aim;
  return { range: Math.hypot(D, dz), pitch: r2d(Math.atan2(D, dz)) };
}

function trackAim(mode) {
  const s = explosion.state;
  const c = cinemaPose(mode);
  if (!s || !state.detonated) return c.aim;
  // quand la tige s'est dissipée, il ne reste que le chapeau en altitude : on relève le cadre
  const lift = 0.24 * (1 - (s.stemFade ?? 1));
  return Math.max(c.aim, s.capC * ((mode === 'street' ? 0.55 : 0.5) + lift));
}

function setView(mode) {
  state.view = mode;
  document.querySelectorAll('.view-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.view === mode);
    b.setAttribute('aria-pressed', String(b.dataset.view === mode));
  });
  document.body.classList.toggle('cinematic', mode === 'cinema' || mode === 'street');
  controls.minClearance = mode === 'street' ? 1.6 : 15;
  const e = state.effects;
  const heading = r2d(controls.desired.heading);
  if (mode === 'globe') {
    state.tracking = false;
    controls.flyTo({ lat: state.lat, lon: state.lon, range: A * 2.4, heading: 0, pitch: 0 });
  } else if (mode === 'tactical') {
    state.tracking = false;
    // après une frappe au sol, on cadre aussi le panache de retombées
    const plume = state.detonated && e.fallout.active ? e.fallout.lengthM : 0;
    const a = (e.fallout.windAngleDeg * Math.PI) / 180;
    const mPerDeg = 111320;
    const lat = state.lat + (plume * 0.4 * Math.sin(a)) / mPerDeg;
    const lon = state.lon + (plume * 0.4 * Math.cos(a)) / (mPerDeg * Math.cos(d2r(state.lat)));
    controls.flyTo({ lat, lon, range: Math.max(Math.max(e.radii.blast1PsiM, e.radii.thermalM) * 3.4, plume * 1.25), heading, pitch: 48 });
  } else {
    const c = cinemaPose(mode);
    const aim = trackAim(mode);
    const p = poseFor(c.D, c.hc, aim);
    state.tracking = true;
    controls.flyTo({ lat: state.lat, lon: state.lon, range: p.range, heading, pitch: p.pitch, aim });
  }
  refresh();
}

document.querySelectorAll('.view-btn').forEach((b) => { b.onclick = () => { sound.playClick(1300); setView(b.dataset.view); }; });
$('#brand-reset-btn').onclick = () => setView('globe');
$('#target-status-box').onclick = () => setView(state.view === 'globe' ? 'cinema' : 'globe');
document.querySelectorAll('.effect-item').forEach((it) => { it.onclick = () => setView('tactical'); });

// ---------- Détonation ----------

function detonate() {
  if (state.armed) return;
  sound.init();
  if (state.detonated) resetSim();
  const e = refresh();
  state.strikes++;
  state.deaths += e.casualties.deaths;
  state.injured += e.casualties.injured;
  saveStats();
  postStrike(e);
  refresh();
  const counter = $('#global-counter-value');
  counter.style.transform = 'scale(1.14)';
  setTimeout(() => { counter.style.transform = 'scale(1)'; }, 220);

  state.armed = true;
  $('#live-telemetry-panel').classList.remove('hidden');
  document.body.classList.add('detonating');
  setPaused(false);
  if (state.view === 'globe') setView('cinema');
  else if (state.view === 'cinema' || state.view === 'street') setView(state.view);
  // le compte à rebours démarre quand la caméra est en place (géré dans la boucle de rendu)
  state.armTimer = 1.4;
  state.whistled = false;
  showAlert(`☢ WEAPON RELEASE — ${e.optimalHobMeters ? `HOB ${fmt(e.optimalHobMeters)} m` : 'SURFACE BURST'}`);
}

function stepArming(dt) {
  if (!state.armed || controls.flight) return;
  state.armTimer -= dt;
  if (!state.whistled && state.armTimer < 1.0) { state.whistled = true; sound.playIncomingDrop(1.0); }
  if (state.armTimer > 0) return;
  const e = state.effects;
  state.armed = false;
  state.detonated = true;
  state.t = 0;
  state.arrived = false;
  state.autoFactor = 1;
  speedHinted = false;
  state.glare = 0;
  explosion.setTarget(state.lat, state.lon);
  explosion.setEffects(e);
  explosion.detonate();
  $('#timeline-scrub-slider').max = String(Math.round(simEnd()));
  // silence au flash ; le son voyage ensuite à sa vraie vitesse jusqu'à la caméra
  const camDist = state.camPos ? explosion.origin.distanceTo(state.camPos) : 20000;
  sound.playDetonationFlash(state.yieldKt, camDist);
  announce(`Detonation: ${e.yieldFormatted} over ${state.targetName || 'the target'}. Shockwave arrives in about ${Math.round(camDist / 340)} seconds.`);
}

function resetSim() {
  sound.stopAll();
  state.armed = false;
  state.detonated = false;
  state.t = 0;
  state.shake = 0;
  explosion.reset();
  $('#thermal-flash-overlay').style.opacity = '0';
  $('#shockwave-alert').classList.add('hidden');
  $('#live-telemetry-panel').classList.add('hidden');
  document.body.classList.remove('detonating');
  renderer.toneMappingExposure = 1;
  uFlashTint.value = 0;
  uGlow.value = 0;
}

let alertTimer = null;
function showAlert(text, ms = 0) {
  $('#shockwave-alert').classList.remove('hidden');
  $('#shockwave-alert-text').textContent = text;
  clearTimeout(alertTimer);
  if (ms) alertTimer = setTimeout(() => $('#shockwave-alert').classList.add('hidden'), ms);
}

$('#detonate-btn').onclick = detonate;
// barre de contrôle réduite : lecture/pause, frise, vitesses visibles d'un coup d'œil, nouvelle frappe
function setPaused(p) {
  state.paused = p;
  const b = $('#mb-play');
  b.textContent = p ? '▶' : '⏸';
  b.title = p ? 'Play' : 'Pause';
  b.setAttribute('aria-label', b.title);
}
$('#mb-play').onclick = () => { sound.playClick(900); setPaused(!state.paused); };
function setSpeed(mode) {
  state.speedMode = mode;
  document.querySelectorAll('.mb-sp').forEach((b) => {
    const on = b.dataset.speed === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
document.querySelectorAll('.mb-sp').forEach((b) => {
  b.onclick = () => { sound.playClick(1000); setSpeed(b.dataset.speed); setPaused(false); };
});
// la première accélération automatique d'une frappe fait clignoter le sélecteur : on voit qu'on peut le régler
let speedHinted = false;
function hintSpeed() {
  if (speedHinted) return;
  speedHinted = true;
  const g = $('#mb-speed-group');
  g.classList.add('hint');
  setTimeout(() => g.classList.remove('hint'), 4500);
}
// nouvelle cible : on efface la frappe et on remonte sur le globe pour viser ailleurs
$('#mb-reset').onclick = () => {
  sound.playClick(750);
  resetSim();
  refresh();
  setView('globe');
  showAlert('PICK A NEW TARGET — CLICK THE GLOBE OR SEARCH A CITY', 5000);
  announce('Strike cleared. Pick a new target: click the globe or search a city.');
};
$('#timeline-scrub-slider').addEventListener('input', (e) => {
  if (!state.detonated) return;
  setPaused(true);
  state.t = parseFloat(e.target.value);
  state.arrived = true;
  $('#shockwave-alert').classList.add('hidden');
});

// ---------- Panneau rendu, audio, modales ----------

// plein écran on/off (API standard + préfixe WebKit ; absent sur iPhone, où le bouton est masqué)
{
  const root = document.documentElement;
  const fsEl = () => document.fullscreenElement || document.webkitFullscreenElement;
  const canFs = document.fullscreenEnabled || document.webkitFullscreenEnabled;
  const btn = $('#fs-btn');
  // déjà lancé depuis l'écran d'accueil (iOS) : on est déjà en plein écran
  const standalone = navigator.standalone || window.matchMedia('(display-mode: standalone)').matches;
  btn.onclick = async () => {
    if (standalone && !canFs) {
      showAlert('ALREADY FULL SCREEN (HOME SCREEN APP)', 3500);
      return;
    }
    // iPhone : pas d'API plein écran dans Safari, on explique la voie « écran d'accueil »
    if (!canFs) {
      showAlert('FULL SCREEN ON IPHONE: SHARE ⬆ → "ADD TO HOME SCREEN", THEN OPEN FROM THE ICON', 6000);
      return;
    }
    try {
      if (fsEl()) await (document.exitFullscreen || document.webkitExitFullscreen).call(document);
      else await (root.requestFullscreen || root.webkitRequestFullscreen).call(root, { navigationUI: 'hide' });
    } catch { /* refusé par le navigateur */ }
  };
  const sync = () => {
    const on = !!fsEl();
    document.body.classList.toggle('is-fullscreen', on);
    btn.title = on ? 'Quitter le plein écran' : 'Plein écran';
  };
  document.addEventListener('fullscreenchange', sync);
  document.addEventListener('webkitfullscreenchange', sync);
}

$('#build-tag').textContent = __BUILD__;

// rapport de dégâts repliable (utile sur téléphone en paysage)
$('.damage-header-row').addEventListener('click', (e) => {
  if (e.target.closest('.burst-btn')) return;
  $('.damage-card').classList.toggle('open');
  $('.damage-header-row').setAttribute('aria-expanded', String($('.damage-card').classList.contains('open')));
});
$('#fx-toggle-header').onclick = () => $('#fx-control-body').classList.toggle('collapsed');
$('#fx-imagery').onchange = (e) => { globe.setImagery(e.target.value); };
// exagération du relief : l'étiquette suit le curseur, le rechargement se fait au relâchement
$('#fx-relief').oninput = (e) => { $('#fx-relief-val').textContent = `×${Number(e.target.value).toFixed(2).replace(/0$/, '')}`; };
$('#fx-relief').onchange = (e) => { globe.setExaggeration(Number(e.target.value)); };
$('#fx-bloom').onchange = (e) => { userBloom = e.target.checked; setBloom(userBloom && QUALITY[quality.tier].bloom); };
$('#fx-quality').onchange = (e) => {
  quality.auto = e.target.value === 'auto';
  if (!quality.auto) applyQuality(e.target.value);
  else refreshQualityLabel();
};
$('#fx-film').onchange = (e) => { uFilm.value = e.target.checked ? 1 : 0; };
$('#fx-fallout').onchange = (e) => { explosion.fallout.enabled = e.target.checked; };
let shakeEnabled = true;
$('#fx-shake').onchange = (e) => { shakeEnabled = e.target.checked; };
$('#audio-toggle-btn').onclick = (e) => {
  sound.setEnabled(!sound.enabled);
  e.currentTarget.textContent = sound.enabled ? '🔊 AUDIO: ON' : '🔇 AUDIO: OFF';
};

// la présentation scientifique est écrite en dur dans index.html (lisible par les moteurs de recherche)
const aboutHtml = $('#about-content').outerHTML;
const CREDITS = () => `<div class="credits">
  <p>${IMAGERY[globe.imagery].attribution}</p><p>${TERRAIN.attribution}</p><p>${VECTOR.attribution}</p>
  <p>Geocoding: <a href="https://photon.komoot.io" target="_blank" rel="noopener">Photon</a> (OpenStreetMap)</p></div>`;
let modalOpener = null;
function openModal(title, html) {
  modalOpener = document.activeElement;
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('#science-modal').classList.remove('hidden');
  $('#close-science-modal').focus();
}
function closeModal() {
  $('#science-modal').classList.add('hidden');
  modalOpener?.focus?.();
}
$('#science-modal').addEventListener('keydown', (e) => {
  e.stopPropagation();
  if (e.key === 'Escape') { closeModal(); return; }
  if (e.key !== 'Tab') return;
  const f = [...$('#science-modal').querySelectorAll('button, a[href], [tabindex]:not([tabindex="-1"])')];
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
$('#science-modal-btn').onclick = () => openModal('SCIENTIFIC MODEL & REFERENCES', aboutHtml);
$('#credits-btn').onclick = () => openModal('MAP DATA', CREDITS());
$('#close-science-modal').onclick = closeModal;
$('#science-modal').onclick = (e) => { if (e.target.id === 'science-modal') closeModal(); };

// éléments « bouton » non natifs : activables au clavier (Entrée / Espace)
document.addEventListener('keydown', (e) => {
  const el = e.target.closest?.('[role="button"][tabindex]');
  if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopPropagation(); el.click(); }
}, true);

window.addEventListener('keydown', (e) => {
  // raccourcis globaux seulement hors des champs et boutons (sinon Espace activerait aussi le bouton)
  if (e.target.closest?.('input, select, textarea, button, a, [role="button"]')) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // Espace : détoner, ou pause/lecture pendant une détonation
  if (e.code === 'Space') { e.preventDefault(); state.detonated ? setPaused(!state.paused) : detonate(); }
  else if (e.key === '1') setView('globe');
  else if (e.key === '2') setView('cinema');
  else if (e.key === '3') setView('tactical');
  else if (e.key === '4') setView('street');
  else if (e.key.toLowerCase() === 'r') { resetSim(); refresh(); }
});

// ---------- Boucle ----------

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

const timer = new THREE.Timer();
timer.connect(document);
let hudTimer = 0, fpsFrames = 0, fps = 0;
const shakeQ = new THREE.Quaternion();
const shakeE = new THREE.Euler();

// au moins 30 min simulées ; plus si le panache de retombées met plus longtemps à se déposer
const simEnd = () => {
  const f = state.effects.fallout;
  return Math.min(36000, Math.max(1800, f.active ? f.arrivalSec * 1.1 : 0));
};

function simSpeed() {
  if (state.paused) return 0;
  if (state.speedMode !== 'auto') return parseFloat(state.speedMode);
  return state.autoFactor;
}

renderer.setAnimationLoop(() => {
  timer.update();
  const dt = Math.min(timer.getDelta(), 0.1);
  uTime.value = (uTime.value + dt) % 1000;

  stepArming(dt);
  // horloge : temps réel pendant le flash et le souffle, puis accéléré « documentaire »
  if (state.detonated) {
    if (state.speedMode === 'auto' && state.t > 8 && state.arrived) {
      // temps réel pendant le souffle, puis accéléré « documentaire » de plus en plus fort jusqu'à la dissipation
      const target = state.t < 30 ? 3 : state.t < 150 ? 8 : state.t < 1500 ? 30 : 120;
      state.autoFactor += (target - state.autoFactor) * Math.min(1, dt * 0.6);
      if (state.autoFactor > 1.5) hintSpeed();
    }
    state.t = Math.min(simEnd(), state.t + dt * simSpeed());
  }

  // la caméra suit la montée du nuage
  if (state.tracking && (state.view === 'cinema' || state.view === 'street') && !controls.flight) {
    const c = cinemaPose(state.view);
    const d = controls.desired;
    d.aim += (trackAim(state.view) - d.aim) * Math.min(1, dt * 1.5);
    // le cadre suit le nuage emporté par le vent
    const st = explosion.state;
    if (st && st.driftM > 50 && !st.dissipated) {
      const P = explosion.origin.clone()
        .addScaledVector(explosion.basis.e, st.driftX * 0.9).addScaledVector(explosion.basis.s, st.driftZ * 0.9);
      const g = ecefToGeodetic(P.x, P.y, P.z);
      d.lat += (g.lat - d.lat) * Math.min(1, dt * 1.5);
      d.lon += (g.lon - d.lon) * Math.min(1, dt * 1.5);
    }
    const p = poseFor(c.D, c.hc, d.aim);
    d.range = p.range;
    d.pitch = d2r(p.pitch);
  }

  // le nuage parti, plus rien à viser en l'air : la vue libre revient au sol
  if (!state.tracking && !controls.flight && (!state.detonated || explosion.state?.dissipated || state.t >= simEnd())) {
    controls.settleAim(dt);
  }

  const pose = controls.update(dt);
  state.camPos = pose.pos;
  const camPos = pose.pos;

  camera.position.set(0, 0, 0);
  camera.quaternion.copy(pose.quat);

  // tremblement à l'arrivée de l'onde de choc
  state.shake *= Math.exp(-dt / 1.4);
  if (shakeEnabled && !reduceMotion.matches && state.shake > 0.002) {
    const a = state.shake, tt = uTime.value;
    shakeE.set(
      (Math.sin(tt * 37.1) + Math.sin(tt * 61.7) * 0.5) * a * 0.012,
      (Math.sin(tt * 43.3) + Math.sin(tt * 71.9) * 0.5) * a * 0.012,
      Math.sin(tt * 29.3) * a * 0.008,
    );
    camera.quaternion.multiply(shakeQ.setFromEuler(shakeE));
  }

  const camR = camPos.length();
  const hAG = Math.max(controls.heightAboveGround, 1);
  const horizon = Math.sqrt(Math.max(camR * camR - B * B, 0));
  camera.near = Math.max(0.3, hAG * 0.02);
  camera.far = horizon + Math.sqrt(R_ATM * R_ATM - B * B) + 1e5;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();

  const localUp = camPos.clone().normalize();
  const fwdH = pose.forward.clone().addScaledVector(localUp, -pose.forward.dot(localUp));
  if (fwdH.lengthSq() < 1e-6) fwdH.copy(pose.up);
  fwdH.normalize();
  // soleil de trois-quarts arrière-gauche : relief lisible, nuages modelés
  // lumière rasante (≈ 25°) : creuse les vallées et fait ressortir les reliefs
  sun.position.copy(localUp).multiplyScalar(0.5).addScaledVector(pose.right, -0.95).addScaledVector(fwdH, 0.15).normalize();

  const alt = controls.camHeight;
  uCenter.value.copy(camPos).negate().applyMatrix4(camera.matrixWorldInverse);
  uHazeCam.value.copy(camPos);
  uHazeCamH.value = alt;
  uHazeSun.value.copy(sun.position);
  globe.uCam.value.copy(camPos);
  stars.material.opacity = THREE.MathUtils.clamp((alt - 40000) / 200000, 0, 0.85);

  // explosion
  const s = explosion.update(state.t, camPos, pose.forward, sun.position, haze, camera.matrixWorld);
  if (state.detonated && s) {
    const e = state.effects;
    const burst = new THREE.Vector3(...geodeticToEcef(d2r(state.lat), d2r(state.lon), explosion.groundH + s.capC));
    const toFb = burst.clone().sub(camPos);
    const dist = toFb.length();
    const gz = new THREE.Vector3(...geodeticToEcef(d2r(state.lat), d2r(state.lon), explosion.groundH));
    const groundDist = gz.distanceTo(camPos);
    const facing = THREE.MathUtils.clamp(toFb.normalize().dot(pose.forward) * 0.6 + 0.55, 0.2, 1);

    // flash thermique : la caméra sature
    const distK = Math.min(1, (e.radii.fireballM * 90) / dist);
    const flash = s.flashIntensity * (s.t < 3 ? 1 : 0) * facing * (0.35 + 0.65 * distK);
    const flashCap = reduceMotion.matches ? 0.35 : 0.94; // flash adouci si l'utilisateur limite les animations
    $('#thermal-flash-overlay').style.opacity = String(Math.min(flashCap, flash * 0.95));
    uFlashTint.value = Math.min(reduceMotion.matches ? 0.3 : 0.85, flash * 0.9);

    // iris automatique : la boule de feu éblouit, puis la pose reste réglée sur le brasier comme sur les photos
    // d'essais : le ciel vire au noir tant qu'il brûle (moins en vue tactique, qui doit rester lisible)
    const flashLum = Math.max(0, s.brightness - 1.5 * s.coreFade);
    const fireK = s.fire * Math.min(1, ((s.capMajor + s.capMinor) * 30) / dist) * facing;
    const flashK = Math.min(6, flashLum * Math.min(1, (s.fireballR * 6) / dist) * facing);
    const glareTarget = Math.max(flashK, fireK * (state.view === 'tactical' ? 3 : 11));
    state.glare += (glareTarget - state.glare) * Math.min(1, dt * (glareTarget > state.glare ? 20 : 2.5));
    renderer.toneMappingExposure = 1 / (1 + state.glare * 0.6);
    explosion.U.gain.value = 1 / renderer.toneMappingExposure;
    explosion.U.fill.value = explosion.U.gain.value ** 0.35;
    const hearth = projectPoint(gz.addScaledVector(explosion.basis.u, s.capC * 0.45), camPos);
    if (hearth) {
      const focal = window.innerHeight / (2 * Math.tan(d2r(camera.fov) / 2));
      const w = (((s.capMajor + s.capMinor) * 3.4) / hearth.depth) * focal;
      uGlowDepth.value.set(camera.near, camera.far, hearth.depth);
      uGlowPos.value.set(hearth.x / window.innerWidth, hearth.y / window.innerHeight);
      uGlowSize.value.set(w / window.innerWidth, (w * 0.36) / window.innerHeight);
    }
    uGlow.value = hearth ? Math.min(1, s.fire * 1.3) * 0.7 : 0;

    // arrivée du souffle sur l'observateur
    if (!state.arrived && s.shockRadiusM >= groundDist && state.t > 0.05) {
      state.arrived = true;
      const psi = overpressureAt(e, groundDist);
      sound.playShockwaveImpact(state.yieldKt, psi);
      state.shake = Math.min(1.6, 0.25 + psi * 0.35);
      showAlert(`⚠ BLAST WAVE IMPACT — ${psi.toFixed(1)} PSI`, 3500);
      announce(`Blast wave reached the camera: ${psi.toFixed(1)} psi.`);
    } else if (!state.arrived && state.t > 0) {
      const eta = (groundDist - s.shockRadiusM) / 340;
      showAlert(`SHOCKWAVE ARRIVAL IN ${eta.toFixed(1)}s (DIST: ${formatDistance(groundDist)})`);
    }
    hudTick(s, groundDist);
  }

  updateTargetMarker(camPos);
  // le réticule de la cible (et son étiquette) a priorité sur les noms de villes
  const tmRect = !tm.classList.contains('hidden-marker') && !tm.classList.contains('edge') && tmPos
    ? [[tmPos.x - 24, tmPos.y - 24, tmPos.x + 120, tmPos.y + 24]] : [];
  labels.update(camPos, performance.now(), tmRect, cloudOccluders(camPos));
  globe.update(camera, camPos, window.innerHeight);

  // rendu à la demande : si rien ne bouge, on ne redessine que 4 fois par seconde
  // (économise batterie et chauffe, et libère le processeur pour charger les tuiles)
  const now = performance.now();
  const q = camera.quaternion;
  const sig = `${camPos.x.toFixed(1)},${camPos.y.toFixed(1)},${camPos.z.toFixed(1)},${q.x.toFixed(5)},${q.y.toFixed(5)},${q.z.toFixed(5)},${state.t},${globe.stats.tiles},${globe.stats.buildings},${dpr},${window.innerWidth}x${window.innerHeight}`;
  const active = sig !== lastSig || controls.flight || state.armed || globe.stats.loading > 0 || now < kickUntil
    || (state.detonated && !state.paused);
  lastSig = sig;
  if (active || now - lastRender > 250) {
    explosion.bakeLight(renderer);
    pipeline.render();
    lastRender = now;
    if (active) { fpsFrames++; activeTime += dt; }
  }

  hudTimer += dt;
  if (hudTimer > 0.5) {
    // la fluidité n'est mesurée que sur les images réellement animées
    fps = activeTime > 0.25 ? Math.round(fpsFrames / activeTime) : 0;
    if (fps) adaptResolution(fps);
    fpsFrames = 0; hudTimer = 0; activeTime = 0;
    const c = controls.current;
    const lat = r2d(c.lat), lon = r2d(c.lon);
    $('#hud-geo').textContent = `${Math.abs(lat).toFixed(4)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(4)}°${lon >= 0 ? 'E' : 'W'} · CAM ALT ${formatDistance(alt)} · ${fps ? `${fps} FPS` : 'IDLE'} · ${QUALITY[quality.tier].label.toUpperCase()}${quality.auto ? ' (AUTO)' : ''} · ${globe.stats.tiles} TILES · ${backend}`;
  }
});

// résolution dynamique : on garde la fluidité quand le volume couvre l'écran
let maxDpr = Math.min(window.devicePixelRatio, isTouch ? 1.5 : 2);
const minDpr = isTouch ? 0.6 : 0.75;
let dpr = Math.min(window.devicePixelRatio, 2), lowFor = 0, highFor = 0, slowFor = 0, smoothFor = 0;
let lastSig = '', lastRender = 0, kickUntil = 0, activeTime = 0;
const kick = (ms = 600) => { kickUntil = performance.now() + ms; };
window.addEventListener('pointerdown', () => kick(1500));
window.addEventListener('wheel', () => kick(800), { passive: true });
window.addEventListener('resize', () => kick());

function applyQuality(tier) {
  const q = QUALITY[tier];
  quality.tier = tier;
  maxDpr = Math.min(window.devicePixelRatio, q.dpr);
  dpr = Math.min(dpr, maxDpr);
  renderer.setPixelRatio(dpr);
  volumePass.setResolutionScale(q.vol);
  uVolScale.value = q.vol;
  explosion.U.steps.value = q.steps;
  explosion.lightEvery = tier === 'low' || tier === 'medium' ? 2 : 1;
  explosion.refraction = q.refraction;
  setBloom(userBloom && q.bloom);
  globe.sse = q.sse;
  globe.buildingRange = q.buildings;
  explosion.fires.setDensity(q.fires);
  explosion.fallout.setDensity(q.flakes);
  lowFor = highFor = slowFor = smoothFor = 0;
  refreshQualityLabel();
  kick();
}
function refreshQualityLabel() {
  const opt = document.querySelector('#fx-quality option[value="auto"]');
  if (opt) opt.textContent = `Auto (${QUALITY[quality.tier].label})`;
}

// 1) la résolution s'adapte en continu ; 2) si elle est au plancher et que ça rame encore,
//    on descend d'un niveau ; si tout est fluide longtemps, on remonte (jusqu'au plafond de l'appareil)
function adaptResolution(f) {
  if (f < 42) { lowFor++; highFor = 0; } else if (f > 56) { highFor++; lowFor = 0; } else { lowFor = highFor = 0; }
  let next = dpr;
  if (lowFor >= 2 && dpr > minDpr) next = Math.max(minDpr, dpr - 0.25);
  if (highFor >= 6 && dpr < maxDpr) next = Math.min(maxDpr, dpr + 0.25);
  if (next !== dpr) { dpr = next; lowFor = highFor = 0; renderer.setPixelRatio(dpr); }

  if (!quality.auto) return;
  const i = TIERS.indexOf(quality.tier);
  slowFor = f < 30 && dpr <= minDpr + 1e-3 ? slowFor + 1 : 0;
  smoothFor = f > 57 && dpr >= maxDpr - 1e-3 ? smoothFor + 1 : 0;
  if (slowFor >= 3 && i > 0) applyQuality(TIERS[i - 1]);
  else if (smoothFor >= 20 && i < TIERS.indexOf(quality.ceiling)) applyQuality(TIERS[i + 1]);
}
applyQuality(quality.tier);

// ---------- Silhouette du champignon (pour cacher les noms qui sont derrière) ----------

const occV = new THREE.Vector3();
function projectPoint(P, camPos) {
  const q = occV.copy(P).sub(camPos).applyMatrix4(camera.matrixWorldInverse);
  if (q.z > -1) return null;
  const depth = -q.z;
  q.applyMatrix4(camera.projectionMatrix);
  return { x: (q.x * 0.5 + 0.5) * window.innerWidth, y: (-q.y * 0.5 + 0.5) * window.innerHeight, depth };
}
// liste d'ellipses écran { x, y, rx, ry, depth } couvrant le chapeau, la tige et le nuage de base
function cloudOccluders(camPos) {
  const s = explosion.state;
  if (!state.detonated || !s || s.dissipated || s.fade < 0.35) return [];
  const focal = window.innerHeight / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  const O = explosion.origin, b = explosion.basis;
  const at = (h, lean) => O.clone().addScaledVector(b.u, h)
    .addScaledVector(b.e, 2 * lean * (1 - lean) * s.driftCx + lean * lean * s.driftX)
    .addScaledVector(b.s, 2 * lean * (1 - lean) * s.driftCz + lean * lean * s.driftZ);
  const out = [];
  const add = (P, rH, rV) => {
    const p = projectPoint(P, camPos);
    if (p) out.push({ x: p.x, y: p.y, rx: (rH / p.depth) * focal, ry: (rV / p.depth) * focal, depth: p.depth - rH });
  };
  // chapeau (ou boule de feu au début)
  const capR = s.toroid > 0.3 ? s.capMajor + s.capMinor * 0.85 : s.capMinor;
  add(at(s.capC, 1), capR, s.capMinor * 1.05);
  // tige (quelques tronçons le long de l'inclinaison)
  if (s.stemTop > 5 && s.stemFade > 0.3) {
    for (const f of [0.15, 0.4, 0.65, 0.88]) add(at(s.stemTop * f, (s.stemTop * f) / Math.max(1, s.capC)), s.stemR * 1.6, s.stemTop * 0.16);
  }
  // nuage de base au sol
  if (s.surgeDensity > 0.2) add(at(s.surgeH * 0.6, 0), s.surgeR * 0.95, s.surgeH * 1.3);
  return out;
}

// ---------- Réticule de cible ----------

const tm = $('#target-marker');
let tmPos = null;
const tmV = new THREE.Vector3(), tmN = new THREE.Vector3();
function lockTargetMarker() {
  tm.classList.remove('locking');
  void tm.offsetWidth; // relance l'animation
  tm.classList.add('locking');
}
function updateTargetMarker(camPos) {
  // pendant l'explosion, le champignon est le repère : on masque le réticule
  if (state.detonated) { tm.classList.add('hidden-marker'); return; }
  const e = state.effects;
  const loc = state.targetName || e.casualties.cityName || fmtCoords(state.lat, state.lon);
  $('#tm-name').textContent = loc.split(',')[0].toUpperCase();
  $('#tm-yield').textContent = state.armed ? `${e.yieldFormatted} · ARMED` : e.yieldFormatted;
  tm.classList.toggle('armed', state.armed);

  const gz = tmN.set(...geodeticToEcef(d2r(state.lat), d2r(state.lon), explosion.groundH ?? 0));
  // derrière l'horizon terrestre ?
  const toCam = tmV.copy(camPos).sub(gz).normalize();
  const behindEarth = gz.clone().normalize().dot(toCam) < -0.02;
  // projection écran (espace rendu = relatif à la caméra)
  const p = tmV.copy(gz).sub(camPos).applyMatrix4(camera.matrixWorldInverse);
  const inFront = p.z < 0;
  p.applyMatrix4(camera.projectionMatrix);
  const W = window.innerWidth, H = window.innerHeight;
  let x = (p.x * 0.5 + 0.5) * W, y = (-p.y * 0.5 + 0.5) * H;
  if (!inFront) { x = W - x; y = H - y; }
  const m = 28;
  // de l'autre côté de la Terre : flèche de bord dans la direction de la cible
  const onScreen = inFront && !behindEarth && x > m && x < W - m && y > m && y < H - m;
  tm.classList.remove('hidden-marker');
  tm.classList.toggle('edge', !onScreen);
  if (!onScreen) {
    // hors champ : flèche plaquée au bord, orientée vers la cible
    const cx = W / 2, cy = H / 2, dx = x - cx, dy = y - cy;
    const k = Math.min((W / 2 - m) / Math.abs(dx || 1e-6), (H / 2 - m) / Math.abs(dy || 1e-6));
    x = cx + dx * k; y = cy + dy * k;
    tm.style.setProperty('--arrow-rot', `${Math.atan2(dy, dx)}rad`);
  }
  tm.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  tmPos = { x, y };
}

let telTimer = 0;
function hudTick(s, camDist) {
  if (telTimer++ % 4) return;
  const e = state.effects;
  $('#tel-temp').textContent = `${fmt(s.t < 0.002 ? s.temperatureK : s.coreTemp)} K`;
  $('#tel-shock-radius').textContent = formatDistance(s.shockRadiusM);
  $('#tel-mach').textContent = `M ${s.machNumber} · ${fmt(s.windSpeedKmh)} km/h`;
  $('#tel-cloud').textContent = formatDistance(s.capC + s.capMinor);
  $('#tel-cam-psi').textContent = state.arrived ? `${overpressureAt(e, camDist).toFixed(1)} psi` : 'pending';
  $('#tel-cam-dist').textContent = formatDistance(camDist);
  $('#mb-time').textContent = `T+${state.t < 100 ? state.t.toFixed(1) : Math.round(state.t)}s`;
  // simulation terminée : le bouton NEW TARGET s'illumine pour inviter à viser ailleurs
  $('#mb-reset').classList.toggle('ended', state.t >= simEnd());
  const af = state.autoFactor;
  $('#mb-auto-x').textContent = `×${af < 9.5 ? af.toFixed(af < 1.05 ? 0 : 1) : Math.round(af)}`;
  const sl = $('#timeline-scrub-slider');
  sl.setAttribute('aria-valuetext', `T plus ${state.t < 120 ? `${Math.round(state.t)} seconds` : `${Math.round(state.t / 60)} minutes`}`);
  if (document.activeElement !== sl) sl.value = String(state.t);
}

initPresets();
refresh();
lockTargetMarker();
controls.flyTo({ lat: state.lat, lon: state.lon, range: A * 2.4, heading: 0, pitch: 0, duration: 0.01 });

markStarted();
window.__gz = { controls, globe, camera, renderer, explosion, state, detonate, setView, setTarget, quality, applyQuality };
