// Sleeve's WebGL landing: one particle system that tells the story as you scroll.
//   0  a glowing Bloch sphere of qubits
//   1  the camera dives inside; the qubits swirl past as a tunnel
//   2  the break: the sphere shatters (orange) and the shards rebuild as a key
//   3  the particles settle into three card frames, handing over to the real trending cards
// The pointer sends ripples through whatever shape is on screen; real trades fire a light pulse.
import {
  WebGLRenderer, Scene, PerspectiveCamera, BufferGeometry, BufferAttribute, ShaderMaterial, Points, AdditiveBlending,
  Vector2, Vector3, Raycaster, Plane, Color, CanvasTexture, LineLoop, LineBasicMaterial, Group, ACESFilmicToneMapping, SRGBColorSpace,
} from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';

const VERT = /* glsl */`
uniform float uTime, uP, uMouseStr, uPulse, uPx, uSize, uBreak, uPulseAmp, uRadial, uTintAmt;
uniform vec3 uMouse, uPulseCol, uTint, uTint2;
attribute vec3 aSphere, aSwirl, aKey, aGrid;
attribute vec4 aRand;
varying vec3 vCol; varying float vA;
float ease(float x){ return x*x*(3.0-2.0*x); }
float stage(float p, float i, float d){ return ease(clamp((p - i + 0.5) * 1.8 - d, 0.0, 1.0)); }
void main(){
  float d = aRand.x * 0.6;
  float s1 = stage(uP, 0.5, d), s2 = stage(uP, 1.5, d), s3 = stage(uP, 2.5, d);
  vec3 p = mix(aSphere, aSwirl, s1);
  // the break: between swirl and key, shards fly outward before they rebuild
  float burst = sin(s2 * 3.14159);
  p = mix(p, aKey, s2) + normalize(aRand.yzw - 0.5) * burst * (1.6 + aRand.x * 2.0);
  p = mix(p, aGrid, s3);
  // living motion
  float t = uTime * 0.6 + aRand.x * 6.2831;
  p += vec3(sin(t * 1.3 + p.y * 2.0), cos(t * 1.1 + p.x * 2.0), sin(t * 0.9 + p.z * 2.0)) * (0.012 + 0.05 * s1);
  // the sphere slowly turns while it is a sphere
  float r = uTime * 0.12 * (1.0 - s1);
  mat2 rot = mat2(cos(r), -sin(r), sin(r), cos(r));
  p.xz = mix(p.xz, rot * p.xz, 1.0 - s3);
  // pointer ripple: particles near the pointer are pushed away and a ring spreads from it
  vec3 dv = p - uMouse; float dist = length(dv.xy);
  float near = exp(-dist * dist * 5.0) * uMouseStr;
  float ring = exp(-pow(dist - mod(uTime * 1.4, 2.5), 2.0) * 30.0) * uMouseStr * 0.35;
  p += normalize(dv + 0.0001) * (near * 0.45 + ring * 0.12);
  // trade pulse: a band of light sweeps down the shape
  float pt = uTime - uPulse;
  float sweep = exp(-pow(p.y - (1.8 - pt * 1.6), 2.0) * 18.0) * step(pt, 2.6);
  float wave = exp(-pow(length(p.xz) - pt * 2.3, 2.0) * 4.0) * step(pt, 2.4) * (1.0 - pt / 2.6);
  float band = mix(sweep, wave, uRadial) * step(0.0, pt) * uPulseAmp;
  p.y += wave * uRadial * 0.16 * uPulseAmp * step(0.0, pt);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float sz = uSize * (0.35 + aRand.y * 0.9) * (1.0 + near * 2.2 + band * 1.5);
  gl_PointSize = sz * uPx / max(0.6, -mv.z);
  // colour: cool blues and violets; orange through the break; white-cyan for the key
  vec3 blue = mix(vec3(0.24, 0.48, 1.0), vec3(0.58, 0.82, 1.0), aRand.z);
  vec3 vio = vec3(0.62, 0.55, 1.0);
  vec3 col = mix(blue, vio, aRand.w * 0.6);
  col = mix(col, mix(uTint, uTint2, aRand.w) * (0.65 + 0.7 * aRand.z), uTintAmt);
  col = mix(col, vec3(1.0, 0.55, 0.24), burst * uBreak);
  col = mix(col, vec3(0.85, 0.95, 1.0), s2 * (1.0 - s3) * 0.6);
  col += vec3(0.6, 0.9, 1.0) * (near * 1.2) + uPulseCol * band;
  vCol = col;
  vA = (0.55 + 0.75 * aRand.y) * (0.55 + 0.45 * clamp(1.0 - (-mv.z - 2.0) * 0.08, 0.2, 1.0));
}`;
const FRAG = /* glsl */`
varying vec3 vCol; varying float vA;
void main(){
  vec2 c = gl_PointCoord - 0.5; float r = length(c);
  float a = smoothstep(0.5, 0.0, r); a = a * a;
  if (a < 0.01) discard;
  gl_FragColor = vec4(vCol * a, a * vA);
}`;

function fib(n, R) {
  const out = new Float32Array(n * 3), ga = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2, r = Math.sqrt(1 - y * y), t = ga * i, k = R * (1 + (Math.random() - 0.5) * 0.04);
    out.set([Math.cos(t) * r * k, y * k, Math.sin(t) * r * k], i * 3);
  }
  return out;
}
function swirl(n) {
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const z = 3 - Math.random() * 14, a = Math.random() * Math.PI * 2 + z * 0.6, r = 0.5 + Math.pow(Math.random(), 0.7) * 3.2;
    out.set([Math.cos(a) * r, Math.sin(a) * r, z], i * 3);
  }
  return out;
}
// A key: ring bow, shaft, three teeth, drawn as points in the xy plane with a little depth.
function key(n) {
  const pts = [], add = (x, y) => pts.push([x, y]);
  for (let i = 0; i < 900; i++) { const a = Math.random() * Math.PI * 2, r = 0.62 + (Math.random() - 0.5) * 0.16; add(-1.35 + Math.cos(a) * r, Math.sin(a) * r); }
  for (let i = 0; i < 300; i++) { const a = Math.random() * Math.PI * 2, r = 0.22 * Math.sqrt(Math.random()); add(-1.35 + Math.cos(a) * r * 0.2, Math.sin(a) * r * 0.2); }
  for (let i = 0; i < 1000; i++) add(-0.75 + Math.random() * 2.2, (Math.random() - 0.5) * 0.18);
  for (const [x0, h] of [[0.75, 0.42], [1.05, 0.3], [1.3, 0.48]]) for (let i = 0; i < 220; i++) add(x0 + Math.random() * 0.14, -Math.random() * h - 0.09);
  const out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { const [x, y] = pts[i % pts.length]; out.set([x * 1.15 + (Math.random() - 0.5) * 0.03, y * 1.15 - 0.75 + (Math.random() - 0.5) * 0.03, (Math.random() - 0.5) * 0.12], i * 3); }
  return out;
}
// Three card frames side by side, edges dense, faces sparse.
function grid(n) {
  const out = new Float32Array(n * 3), W = 1.5, H = 1.0, gap = 0.25;
  for (let i = 0; i < n; i++) {
    const c = i % 3, cx = (c - 1) * (W + gap); let x, y;
    if (Math.random() < 0.7) { const e = Math.random() * 2 * (W + H); x = e < W ? e : e < W + H ? W : e < 2 * W + H ? 2 * W + H - e : 0; y = e < W ? 0 : e < W + H ? e - W : e < 2 * W + H ? H : 2 * (W + H) - e; }
    else { x = Math.random() * W; y = Math.random() * H; }
    out.set([cx - W / 2 + x, y - H / 2 - 0.1, (Math.random() - 0.5) * 0.05], i * 3);
  }
  return out;
}

// The coin page's backdrop: a slow spiral disk around a bright core, tinted to the coin.
function galaxy(n) {
  const out = new Float32Array(n * 3), g = () => (Math.random() + Math.random() + Math.random() - 1.5) / 1.5;
  for (let i = 0; i < n; i++) {
    if (i < n * 0.12) { const u = Math.random() * 2 - 1, a = Math.random() * 6.2832, r = 0.55 * Math.cbrt(Math.random()), q = Math.sqrt(1 - u * u); out.set([q * Math.cos(a) * r, u * r * 0.85, q * Math.sin(a) * r], i * 3); continue; }
    const arm = i % 3, rr = 0.75 + Math.pow(Math.random(), 0.8) * 2.9, a = arm * 2.094 + rr * 1.35 + g() * 0.32;
    out.set([Math.cos(a) * rr + g() * 0.12, g() * (0.05 + 0.04 * rr), Math.sin(a) * rr + g() * 0.12], i * 3);
  }
  return out;
}
const hsl = (h, s, l) => new Color().setHSL(((h % 360) + 360) % 360 / 360, s, l);

export function mount(host, opts = {}) {
  const coin = opts.mode === 'coin';
  const small = matchMedia('(max-width: 760px)').matches || (navigator.hardwareConcurrency || 8) <= 4;
  const N = coin ? (small ? 6000 : 15000) : small ? 9000 : 22000;
  const renderer = new WebGLRenderer({ antialias: false, alpha: true, powerPreference: 'high-performance' });
  const dpr = Math.min(small ? 1.5 : 1.75, devicePixelRatio || 1);
  renderer.setPixelRatio(dpr); renderer.toneMapping = ACESFilmicToneMapping; renderer.outputColorSpace = SRGBColorSpace;
  renderer.setClearColor(0x000000, 0);
  host.append(renderer.domElement);
  const scene = new Scene(), camera = new PerspectiveCamera(52, 1, 0.05, 60);
  camera.position.set(0, 0, 6.2);

  const geo = new BufferGeometry(), rnd = new Float32Array(N * 4);
  for (let i = 0; i < N * 4; i++) rnd[i] = Math.random();
  const sphere = coin ? galaxy(N) : fib(N, 1.6);
  geo.setAttribute('position', new BufferAttribute(sphere, 3));
  geo.setAttribute('aSphere', new BufferAttribute(sphere, 3));
  geo.setAttribute('aSwirl', new BufferAttribute(swirl(N), 3));
  geo.setAttribute('aKey', new BufferAttribute(key(N), 3));
  geo.setAttribute('aGrid', new BufferAttribute(grid(N), 3));
  geo.setAttribute('aRand', new BufferAttribute(rnd, 4));
  const uni = { uTime: { value: 0 }, uP: { value: 0 }, uMouse: { value: new Vector3(9, 9, 0) }, uMouseStr: { value: 0 }, uPulse: { value: -10 },
    uPx: { value: dpr * (small ? 1.6 : 1.9) }, uSize: { value: small ? 7.5 : 7.0 }, uBreak: { value: 1 },
    uPulseAmp: { value: 1 }, uRadial: { value: coin ? 1 : 0 }, uPulseCol: { value: new Color(0.5, 0.9, 1.0) },
    uTintAmt: { value: 0 }, uTint: { value: new Color() }, uTint2: { value: new Color() } };
  const setHue = (h) => { if (h == null) return; uni.uTint.value.copy(hsl(h, 0.85, 0.62)); uni.uTint2.value.copy(hsl(h + 38, 0.8, 0.7)); uni.uTintAmt.value = 0.85; };
  if (coin) setHue(opts.hue);
  const mat = new ShaderMaterial({ vertexShader: VERT, fragmentShader: FRAG, uniforms: uni, transparent: true, depthWrite: false, blending: AdditiveBlending });
  const points = new Points(geo, mat); points.frustumCulled = false; scene.add(points);

  // Bloch rings and axis, visible only while it is a sphere
  const rings = new Group(), ringMat = new LineBasicMaterial({ color: new Color(0.5, 0.7, 1), transparent: true, opacity: 0.18, blending: AdditiveBlending });
  const circle = (fn) => { const g = new BufferGeometry(), a = new Float32Array(129 * 3); for (let i = 0; i <= 128; i++) a.set(fn((i / 128) * Math.PI * 2), i * 3); g.setAttribute('position', new BufferAttribute(a, 3)); return new LineLoop(g, ringMat); };
  rings.add(circle((u) => [Math.cos(u) * 1.64, 0, Math.sin(u) * 1.64]), circle((u) => [Math.cos(u) * 1.64, Math.sin(u) * 1.64, 0]), circle((u) => [0, Math.sin(u) * 1.64, Math.cos(u) * 1.64]));
  rings.rotation.x = 0.35; if (!coin) scene.add(rings);

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new Vector2(1, 1), small ? 0.75 : 1.05, 0.62, 0.0);
  composer.addPass(bloom); composer.addPass(new OutputPass());

  const size = () => { const w = host.clientWidth, h = host.clientHeight; renderer.setSize(w, h, false); composer.setSize(w, h); camera.aspect = w / h; camera.fov = w < 760 ? 64 : 52; camera.updateProjectionMatrix(); };
  size(); const ro = new ResizeObserver(size); ro.observe(host);

  // pointer: projected onto the plane through the shape, eased in and out
  const ray = new Raycaster(), plane = new Plane(new Vector3(0, 0, 1), 0), ndc = new Vector2(), hit = new Vector3();
  let target = 0, last = 0, mx = 0, my = 0;
  const onMove = (e) => { const b = host.getBoundingClientRect(); ndc.set(((e.clientX - b.left) / b.width) * 2 - 1, -((e.clientY - b.top) / b.height) * 2 + 1); mx = ndc.x; my = ndc.y; target = 1; last = performance.now(); };
  addEventListener('pointermove', onMove, { passive: true });
  const onDown = (e) => { if (e.target === renderer.domElement || host.contains(e.target)) api.pulse(); };
  host.addEventListener('pointerdown', onDown);

  let progress = 0, shown = 0, raf = 0, visible = true, alive = true;
  const io = new IntersectionObserver(([e]) => { visible = e.isIntersecting; }); io.observe(host);
  const t0 = performance.now(), cam = new Vector3(), look = new Vector3();
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (!visible || document.hidden) return;
    const t = (now - t0) / 1000;
    if (coin) {
      uni.uTime.value = t;
      const wide = host.clientWidth > 900, side = wide ? -1.05 : 0;
      points.position.set(side, wide ? -0.5 : -0.2, 0);
      cam.set(mx * 0.45, (wide ? 1.15 : 1.6) + my * 0.25, wide ? 6.4 : 7.6); camera.position.lerp(cam, 0.05); camera.lookAt(0, 0, 0);
      if (now - last > 3500) target = 0;
      uni.uMouseStr.value += (target - uni.uMouseStr.value) * 0.07;
      ray.setFromCamera(ndc, camera); if (ray.ray.intersectPlane(plane, hit)) uni.uMouse.value.lerp(hit.sub(points.position), 0.25);
      bloom.strength = small ? 0.5 : 0.7;
      composer.render(); return;
    }
    shown += (progress - shown) * 0.08;               // eased scroll
    const s = shown;
    uni.uTime.value = t;
    uni.uP.value = s < 0.2 ? 0 : s < 0.42 ? (s - 0.2) / 0.22 : s < 0.5 ? 1 : s < 0.68 ? 1 + (s - 0.5) / 0.18 : s < 0.76 ? 2 : Math.min(3, 2 + (s - 0.76) / 0.16);
    // camera path: hold, dive inside, pull back for the key, settle in front of the cards
    const k = (a, b, x) => Math.min(1, Math.max(0, (x - a) / (b - a)));
    const dive = k(0.18, 0.4, s), back = k(0.46, 0.62, s), settle = k(0.76, 0.95, s);
    cam.set(mx * 0.35 * (1 - dive * 0.5), my * 0.25, 6.2 - dive * 6.4 + back * 6.2 - settle * 0.6);
    look.set(0, -settle * 0.1, cam.z - 6);
    camera.position.lerp(cam, 0.08); camera.lookAt(look.x, look.y, Math.min(look.z, camera.position.z - 1));
    ringMat.opacity = 0.18 * (1 - k(0.12, 0.3, s)); rings.visible = ringMat.opacity > 0.01;
    rings.rotation.y = t * 0.12;
    const side = (host.clientWidth > 900 ? 1.9 : 0) * (1 - k(0.08, 0.3, s));
    points.position.x = side; rings.position.x = side;
    if (now - last > 3500) target = 0;
    uni.uMouseStr.value += (target - uni.uMouseStr.value) * 0.07;
    ray.setFromCamera(ndc, camera); if (ray.ray.intersectPlane(plane, hit)) uni.uMouse.value.lerp(hit, 0.25);
    bloom.strength = (small ? 0.75 : 1.05) + Math.sin(uni.uP.value * Math.PI) * 0.15;
    composer.render();
  }
  raf = requestAnimationFrame(frame);

  const api = {
    setProgress(p) { progress = Math.min(1, Math.max(0, p)); },
    pulse(buy = true, amp = 1) {
      uni.uPulse.value = (performance.now() - t0) / 1000; uni.uPulseAmp.value = amp;
      uni.uPulseCol.value.setRGB(...(coin ? (buy ? [0.35, 1, 0.7] : [1, 0.42, 0.22]) : [0.5, 1, 0.8]));
    },
    setHue,
    destroy() {
      if (!alive) return; alive = false; cancelAnimationFrame(raf); ro.disconnect(); io.disconnect();
      removeEventListener('pointermove', onMove); host.removeEventListener('pointerdown', onDown);
      geo.dispose(); mat.dispose(); composer.dispose?.(); renderer.dispose(); renderer.domElement.remove();
    },
  };
  return api;
}

// ---------- the whole site's backdrop: a deep starfield you drift through. Changing page dissolves it:
// every star breaks loose, drifts, and settles into a new field, the way the landing's key falls apart.
const SPACE_VERT = /* glsl */`
uniform float uTravel, uTime, uPx, uSize, uPulse, uPulseAmp, uTintAmt, uDim, uMorph;
uniform vec3 uTint, uTint2, uPulseCol;
attribute vec3 aBase, aBase2; attribute vec4 aRand;
varying vec3 vCol; varying float vA; varying float vG;
const float L = 48.0;
void main(){
  float m = clamp(uMorph * 1.6 - aRand.x * 0.6, 0.0, 1.0); m = m * m * (3.0 - 2.0 * m);
  float burst = sin(m * 3.14159);
  vec3 p = mix(aBase, aBase2, m) + normalize(aRand.yzw - 0.5) * burst * (1.0 + aRand.x * 2.6);
  p.z = mod(p.z + uTravel, L) - (L - 5.0);
  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;
  float depth = -mv.z;
  float big = step(0.982, aRand.y) * 2.4;
  float tw = 0.72 + 0.28 * sin(uTime * (0.8 + aRand.z * 2.6) + aRand.w * 40.0);
  gl_PointSize = clamp(2.1 * uSize * uPx * (0.55 + aRand.y * 0.8 + big) * (0.3 + 5.5 / max(depth, 1.0)) * (1.0 + burst * 0.5), uPx * 5.5, 72.0);
  vG = floor(fract(aRand.x * 13.7 + aRand.y * 5.3) * 32.0);
  // the quantum rain's palette: cyan, violet, deep blue, ice, lilac, and a few white
  float k = fract(aRand.z * 5.97 + aRand.w * 3.13);
  vec3 col = k < 0.2 ? vec3(0.37, 0.83, 1.0) : k < 0.36 ? vec3(0.61, 0.55, 1.0) : k < 0.56 ? vec3(0.24, 0.48, 1.0)
           : k < 0.74 ? vec3(0.5, 0.9, 1.0) : k < 0.88 ? vec3(0.79, 0.72, 1.0) : vec3(0.92, 0.96, 1.0);
  col = mix(col, vec3(0.5, 0.9, 1.0), burst * 0.35);
  float pt = uTime - uPulse;
  col += uPulseCol * exp(-pt * 2.4) * step(0.0, pt) * uPulseAmp * 0.9;
  vCol = col;
  vA = tw * (0.45 + 0.7 * aRand.y + big * 0.3) * smoothstep(40.0, 16.0, depth) * smoothstep(0.3, 1.8, depth) * uDim * (1.0 + burst * 0.4);
}`;
const SPACE_DOT = /* glsl */`
uniform sampler2D uGlyphs;
varying vec3 vCol; varying float vA; varying float vG;
void main(){
  vec2 cell = vec2(mod(vG, 8.0), floor(vG / 8.0));
  vec2 uv = vec2((cell.x + gl_PointCoord.x) / 8.0, 1.0 - (cell.y + gl_PointCoord.y) / 4.0);
  float a = smoothstep(0.3, 0.55, texture2D(uGlyphs, uv, -0.8).a);
  if (a < 0.02) discard;
  gl_FragColor = vec4(vCol * a, a * vA);
}`;
// the quantum rain's symbols, drawn once into an 8x4 atlas the stars sample from
function glyphAtlas() {
  const G = ['|0⟩', '|1⟩', '|+⟩', '|−⟩', '|ψ⟩', '⟨ψ|', 'H', 'X', 'Z', 'T', '⊗', '√½', 'π/4', 'e^iθ', 'α', 'β', 'ρ', 'Σ', 'QFT', 'CNOT', 'U', '0', '1', 'λ', 'ħ', 'ψ', 'φ', 'θ', '⊕', 'Y', 'S', '∞'];
  const c = document.createElement('canvas'); c.width = 1024; c.height = 512;
  const g = c.getContext('2d');
  const draw = () => {
    const fam = getComputedStyle(document.body).fontFamily || 'ui-sans-serif, system-ui, sans-serif';
    g.clearRect(0, 0, c.width, c.height); g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle';
    G.forEach((t, i) => {
      const x = (i % 8) * 128 + 64, y = Math.floor(i / 8) * 128 + 66;
      let px = 88; g.font = `500 ${px}px ${fam}`;
      while (g.measureText(t).width > 116 && px > 28) { px -= 4; g.font = `500 ${px}px ${fam}`; }
      g.fillText(t, x, y);
    });
  };
  draw();
  const tex = new CanvasTexture(c); tex.anisotropy = 1;
  document.fonts?.ready.then(() => { draw(); tex.needsUpdate = true; });
  return tex;
}

export function space(host) {
  const small = matchMedia('(max-width: 760px)').matches || (navigator.hardwareConcurrency || 8) <= 4;
  const N = small ? 1800 : 3500;
  const renderer = new WebGLRenderer({ antialias: false, alpha: true, powerPreference: 'high-performance' });
  const dpr = Math.min(small ? 1.5 : 2, devicePixelRatio || 1);
  renderer.setPixelRatio(dpr); renderer.toneMapping = ACESFilmicToneMapping; renderer.outputColorSpace = SRGBColorSpace; renderer.setClearColor(0x000000, 0);
  host.append(renderer.domElement);
  const scene = new Scene(), camera = new PerspectiveCamera(58, 1, 0.05, 80);
  camera.position.set(0, 0, 6);
  const field = () => { const f = new Float32Array(N * 3); for (let i = 0; i < N; i++) { const a = Math.random() * Math.PI * 2, r = 0.9 + Math.pow(Math.random(), 0.72) * 8; f.set([Math.cos(a) * r * 1.05, Math.sin(a) * r * 0.72, -Math.random() * 48], i * 3); } return f; };
  const A = field(), B = field(), rnd = new Float32Array(N * 4);
  for (let i = 0; i < N * 4; i++) rnd[i] = Math.random();
  const uni = { uTravel: { value: 0 }, uTime: { value: 0 }, uPx: { value: dpr * (small ? 1.5 : 1.7) }, uSize: { value: small ? 2.6 : 2.4 }, uMorph: { value: 0 },
    uPulse: { value: -10 }, uPulseAmp: { value: 0 }, uPulseCol: { value: new Color(0.5, 1, 0.8) }, uTintAmt: { value: 0 }, uTint: { value: new Color() }, uTint2: { value: new Color() }, uDim: { value: 1.0 }, uGlyphs: { value: glyphAtlas() } };
  const geo = new BufferGeometry();
  geo.setAttribute('position', new BufferAttribute(A, 3)); geo.setAttribute('aBase', new BufferAttribute(A, 3)); geo.setAttribute('aBase2', new BufferAttribute(B, 3));
  geo.setAttribute('aRand', new BufferAttribute(rnd, 4));
  const mat = new ShaderMaterial({ vertexShader: SPACE_VERT, fragmentShader: SPACE_DOT, uniforms: uni, transparent: true, depthWrite: false, blending: AdditiveBlending });
  const dots = new Points(geo, mat); dots.frustumCulled = false; scene.add(dots);

  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new Vector2(1, 1), 0.08, 0.25, 0.2);
  composer.addPass(bloom); composer.addPass(new OutputPass());
  const size = () => { const w = host.clientWidth || innerWidth, h = host.clientHeight || innerHeight; renderer.setSize(w, h, false); composer.setSize(w, h); camera.aspect = w / h; camera.updateProjectionMatrix(); };
  size(); const ro = new ResizeObserver(size); ro.observe(host);

  let mx = 0, my = 0;
  const onMove = (e) => { mx = e.clientX / innerWidth * 2 - 1; my = e.clientY / innerHeight * 2 - 1; };
  addEventListener('pointermove', onMove, { passive: true });
  const t0 = performance.now(); let prev = t0, raf = 0, alive = true;
  let mFrom = 0, mTo = 0, mAt = -1, resolveMid = null;
  const DUR = 1.6;
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (document.hidden) { prev = now; return; }
    const dt = Math.min(0.05, (now - prev) / 1000); prev = now;
    let burst = 0;
    if (mAt >= 0) {
      const k = Math.min(1, (now - mAt) / 1000 / DUR);
      uni.uMorph.value = mFrom + (mTo - mFrom) * k;
      burst = Math.sin(k * Math.PI);
      if (k >= 0.4 && resolveMid) { resolveMid(); resolveMid = null; }
      if (k >= 1) mAt = -1;
    }
    uni.uTravel.value += (0.5 + burst * 1.5) * dt; uni.uTime.value = (now - t0) / 1000;
    camera.position.x += (mx * 0.5 - camera.position.x) * 0.03; camera.position.y += (-my * 0.35 - camera.position.y) * 0.03;
    camera.lookAt(0, 0, -30);
    bloom.strength = 0.08 + burst * 0.2;
    composer.render();
  }
  raf = requestAnimationFrame(frame);
  return {
    // dissolve into the other field; resolves once the stars have broken loose, so the page can change under them
    warp() {
      if (mAt >= 0) return Promise.resolve();
      mFrom = uni.uMorph.value; mTo = mFrom < 0.5 ? 1 : 0; mAt = performance.now();
      return new Promise((r) => { resolveMid = r; setTimeout(() => { if (resolveMid === r) { r(); resolveMid = null; } }, 1200); });
    },
    pulse(buy = true, amp = 1) { uni.uPulse.value = (performance.now() - t0) / 1000; uni.uPulseAmp.value = amp * 0.6; uni.uPulseCol.value.setRGB(...(buy ? [0.5, 0.9, 1] : [0.79, 0.72, 1])); },
    setHue() { /* stars keep the rain's colours on every page */ },
    dim(v) { uni.uDim.value = v; },
    destroy() { if (!alive) return; alive = false; cancelAnimationFrame(raf); ro.disconnect(); removeEventListener('pointermove', onMove);
      geo.dispose(); mat.dispose(); composer.dispose?.(); renderer.dispose(); renderer.domElement.remove(); },
  };
}
