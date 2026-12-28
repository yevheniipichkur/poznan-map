// Poznań map for three.js: loads the tiles round a point, drops the ones left behind.
//   const city = await new PoznanMap('path/to/poznan-map/').init(); scene.add(city);
//   every frame: city.update(car.position)
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

export class PoznanMap extends THREE.Group {
  /** base: reach of streets and houses, detail: reach of small things, all in metres */
  constructor(url = './', { base = 800, detail = 260, parallel = 6, shadows = false } = {}) {
    super(); this.name = 'Poznan'; this.url = url.replace(/\/?$/, '/'); this.reach = { base, detail, objects: base }; this.parallel = parallel; this.shadows = shadows;
    this.live = new Map(); this.queue = []; this.busy = 0; this.shared = new Map(); this.last = new THREE.Vector3(Infinity, 0, 0);
    this.loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
    // every material and picture is loaded once and used by all tiles
    this.loader.register(parser => ({ name: 'POZNAN_SHARED_MATERIALS', loadMaterial: i => {
      const n = parser.json.materials[i].name; if (!this.shared.has(n)) this.shared.set(n, parser.loadMaterial(i).then(m => this.#finish(m, parser.json.materials[i]))); return this.shared.get(n);
    } }));
  }
  #finish(m, def) {
    for (const k of ['map', 'normalMap', 'roughnessMap']) if (m[k]) m[k].anisotropy = 8;
    if (def.extras?.tintMask) m.onBeforeCompile = s => {   // the colour of a house goes on its walls only, not on its windows
      s.fragmentShader = s.fragmentShader.replace('#include <color_fragment>', '#if defined( USE_COLOR ) || defined( USE_COLOR_ALPHA )\n diffuseColor.rgb *= mix( vec3( 1.0 ), vColor.rgb, texture2D( roughnessMap, vRoughnessMapUv ).r );\n#endif');
    };
    if (def.name === 'Leaves') { m.roughness = 1; m.color.setRGB(.46, .6, .3); m.onBeforeCompile = s => {   // a crown is lit as one round thing, not as single cards
      s.fragmentShader = s.fragmentShader.replace('#include <normal_fragment_maps>', 'normal = normalize( normalize( vNormal ) * 0.45 + ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz * 0.8 );');
    }; }
    return m;
  }
  async #glb(file) {
    const g = (await this.loader.loadAsync(this.url + file)).scene, jobs = [];
    g.traverse(o => { if (!o.isMesh) return; o.castShadow = o.receiveShadow = this.shadows; o.matrixAutoUpdate = false; jobs.push(this.shared.get(o.material.name)?.then(m => { m.vertexColors = !!o.geometry.attributes.color; o.material = m; })); });
    await Promise.all(jobs); g.updateMatrixWorld(true); return g;
  }
  async init() {
    this.map = await (await fetch(this.url + 'map.json')).json(); const v = '?v=' + this.map.version;
    const [lib, around] = await Promise.all([this.#glb('objects.glb' + v), this.#glb('around.glb' + v)]); this.add(around); this.kit = {};
    for (const o of lib.children) { const parts = []; o.traverse(m => { if (m.isMesh) parts.push(m); }); (this.kit[o.userData.name ?? o.name] ??= []).push(...parts); }
    return this;
  }
  #gap(key, p) { const t = this.map.tileSize, [i, j] = key.split('_').map(Number); return Math.hypot(Math.max(i * t - p.x, p.x - (i + 1) * t, 0), Math.max(j * t + p.z, -p.z - (j + 1) * t, 0)); }
  /** call it with the position of the car or camera; cheap when nothing changed */
  update(p) {
    if (Math.hypot(p.x - this.last.x, p.z - this.last.z) < 15) return; this.last.copy(p); this.queue = [];
    for (const [key, files] of Object.entries(this.map.tiles)) {
      const d = this.#gap(key, p);
      for (const layer of ['base', 'detail', 'objects']) {
        if (!files[layer]) continue; const id = `${key}.${layer}`, on = this.live.get(id), near = d < this.reach.detail;
        if (d < this.reach[layer]) { if (!on || layer === 'objects' && on.near !== near) this.queue.push({ d: d + (layer === 'base' ? 0 : 60), id, key, layer, near, hash: files[layer][1] }); }
        else if (on && d > this.reach[layer] + 150) this.#drop(id);
      }
    }
    this.queue.sort((a, b) => a.d - b.d); this.#next();
  }
  #drop(id) { const o = this.live.get(id); this.live.delete(id); if (!o?.group) return; this.remove(o.group); o.group.traverse(m => { if (m.isInstancedMesh) m.dispose(); else if (m.isMesh) m.geometry.dispose(); }); }
  #next() {
    while (this.busy < this.parallel && this.queue.length) {
      const q = this.queue.shift(), old = this.live.get(q.id); if (old?.loading) continue; const slot = { loading: true, near: q.near, group: old?.group }; this.live.set(q.id, slot); this.busy++;
      (q.layer === 'objects' ? this.#objects(q) : this.#glb(`tiles/${q.id}.glb?v=${q.hash}`)).then(g => { if (this.live.get(q.id) !== slot) return; if (old?.group) { this.remove(old.group); old.group.traverse(m => m.isInstancedMesh && m.dispose()); } slot.group = g; slot.loading = false; g.name = q.id; this.add(g); })
        .catch(e => { console.warn('Poznan map', q.id, e); this.live.delete(q.id); }).finally(() => { this.busy--; this.#next(); });
    }
  }
  /** things that repeat: near everything, further away only trees and lamps in their light form */
  async #objects(q) {
    const list = await (await fetch(`${this.url}tiles/${q.id}.json?v=${q.hash}`)).json(), g = new THREE.Group(), M = new THREE.Matrix4(), R = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0), at = new THREE.Vector3(), size = new THREE.Vector3();
    for (const [name, a] of Object.entries(list)) {
      const info = this.map.objects[name]; if (!q.near && !['Trees', 'Lamps'].includes(info.kind)) continue;
      for (const part of this.kit[!q.near && info.far || name] ?? []) {
        const n = a.length / 5, m = new THREE.InstancedMesh(part.geometry, part.material, n); m.castShadow = m.receiveShadow = this.shadows;
        for (let i = 0; i < n; i++) m.setMatrixAt(i, M.compose(at.fromArray(a, i * 5), R.setFromAxisAngle(up, a[i * 5 + 3]), size.setScalar(a[i * 5 + 4])).multiply(part.matrixWorld));
        m.computeBoundingSphere(); g.add(m);
      }
    }
    return g;
  }
  /** height of the street under a point, or null while that tile is not loaded */
  heightAt(x, z, from = 300) {
    const t = this.map.tileSize, k = `${Math.floor(x / t)}_${Math.floor(-z / t)}.base`, g = this.live.get(k)?.group; if (!g) return null;
    this.ray ??= new THREE.Raycaster(); this.ray.set(at0.set(x, from, z), down); const hit = this.ray.intersectObjects(g.children, true).find(h => /^Ground/.test(h.object.name) || /^Ground/.test(h.object.parent?.name)); return hit ? hit.point.y : null;
  }
  get ready() { return this.busy === 0 && this.queue.length === 0; }
}
const at0 = new THREE.Vector3(), down = new THREE.Vector3(0, -1, 0);
