/**
 * 鱼台县城街道资产工厂 —— 鲁西南街道家具模块
 *
 * 全部输出为共享 BufferGeometry + 共享顶点色材质的 InstancedMesh 友好资产：
 *  - 白色京式机非隔离护栏（倒 U 型拱形花纹 + 底座，按 2.0 m 模数沿折线批量铺设）；
 *  - 主干道双挑臂玉兰/弯杆路灯 + 支路单臂路灯；
 *  - 路口悬臂式红绿灯系统（三色自发光灯盘 + 绿/红倒计时数字灯箱，按相位组统一切换）；
 *  - 中国标准蓝底白字 T 型路名牌（Canvas 图集自动绘制“湖陵二路 / 鱼新一路 / 观鱼大道”与东/西/南/北）；
 *  - 西支河石望柱护栏（按 2.0 m 模数沿折线铺设）；
 *  - 县城公交候车亭、法桐树池、配电箱、双桶垃圾桶。
 *
 * 所有静态家具共用一个顶点色标准材质，按几何类型各 1 个 Draw Call。
 */
import * as THREE from 'three';

type RGB = [number, number, number];

const _tmpColor = new THREE.Color();
const _tmpPos = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpEuler = new THREE.Euler();
const _tmpMat = new THREE.Matrix4();
const _tmpMatB = new THREE.Matrix4();

function rgb(hex: number): RGB {
  _tmpColor.setHex(hex);
  return [_tmpColor.r, _tmpColor.g, _tmpColor.b];
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

// ---------------------------------------------------------------------------
// 顶点色几何拼装器（同时输出 UV，供候车亭线路图贴图 / 路灯发光遮罩使用）
// ---------------------------------------------------------------------------

/** 默认 UV：落在共享图集与发光遮罩的“不着色 / 不发光”纯白区域 */
const DEFAULT_UV: readonly [number, number] = [0.06, 0.5];
/** 灯体（玉兰灯罩壳体）发光 UV：命中发光遮罩的暖白纹理元（略低于全亮透镜） */
const LAMP_BODY_GLOW_UV: readonly [number, number] = [0.375, 0.5];
/** 发光局部 UV：命中路灯 emissiveMap 的全亮白色纹理元（透镜 / 腰线） */
const GLOW_UV: readonly [number, number] = [0.875, 0.5];

class FurnitureBuilder {
  readonly pos: number[] = [];
  readonly nor: number[] = [];
  readonly col: number[] = [];
  readonly uv: number[] = [];
  readonly idx: number[] = [];

  get vertexCount(): number {
    return this.pos.length / 3;
  }

  private pushVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    color: RGB,
    uv: readonly [number, number],
  ): void {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.col.push(color[0], color[1], color[2]);
    this.uv.push(uv[0], uv[1]);
  }

  add(
    geom: THREE.BufferGeometry,
    matrix: THREE.Matrix4 | null,
    color: RGB,
    uv: readonly [number, number] = DEFAULT_UV,
  ): void {
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
    const norAttr = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const base = this.vertexCount;
    const nm = new THREE.Matrix3();
    if (matrix) nm.getNormalMatrix(matrix);
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();
    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i);
      if (matrix) v.applyMatrix4(matrix);
      if (norAttr) {
        n.fromBufferAttribute(norAttr, i);
        if (matrix) n.applyMatrix3(nm).normalize();
        else n.normalize();
      } else {
        n.set(0, 1, 0);
      }
      this.pushVertex(v.x, v.y, v.z, n.x, n.y, n.z, color, uv);
    }
    const index = geom.getIndex();
    if (index) {
      for (let i = 0; i < index.count; i++) this.idx.push(base + index.getX(i));
    } else {
      for (let i = 0; i < posAttr.count; i++) this.idx.push(base + i);
    }
  }

  /** 按局部顶点位置逐点着色（花岗岩渐变、麻点等），UV 使用默认值。 */
  addColored(
    geom: THREE.BufferGeometry,
    matrix: THREE.Matrix4 | null,
    colorFn: (x: number, y: number, z: number) => RGB,
  ): void {
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
    const norAttr = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const base = this.vertexCount;
    const nm = new THREE.Matrix3();
    if (matrix) nm.getNormalMatrix(matrix);
    const v = new THREE.Vector3();
    const n = new THREE.Vector3();
    for (let i = 0; i < posAttr.count; i++) {
      v.fromBufferAttribute(posAttr, i);
      const lx = v.x;
      const ly = v.y;
      const lz = v.z;
      if (matrix) v.applyMatrix4(matrix);
      if (norAttr) {
        n.fromBufferAttribute(norAttr, i);
        if (matrix) n.applyMatrix3(nm).normalize();
        else n.normalize();
      } else {
        n.set(0, 1, 0);
      }
      const c = colorFn(lx, ly, lz);
      this.pushVertex(v.x, v.y, v.z, n.x, n.y, n.z, c, DEFAULT_UV);
    }
    const index = geom.getIndex();
    if (index) {
      for (let i = 0; i < index.count; i++) this.idx.push(base + index.getX(i));
    } else {
      for (let i = 0; i < posAttr.count; i++) this.idx.push(base + i);
    }
  }

  addBox(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    color: RGB,
    rx = 0,
    ry = 0,
    rz = 0,
    uv: readonly [number, number] = DEFAULT_UV,
  ): void {
    _tmpEuler.set(rx, ry, rz);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(cx, cy, cz);
    _tmpScale.set(sx, sy, sz);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    this.add(UNIT_BOX, _tmpMat, color, uv);
  }

  /** 添加单个四边形面（p0→p1→p2→p3 逆时针绕序，自动计算法线），仅 2 个三角形。 */
  addQuadFace(
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    p3: readonly [number, number, number],
    color: RGB,
    uvs?: readonly (readonly [number, number])[],
  ): void {
    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0];
    const vy = p2[1] - p0[1];
    const vz = p2[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    const base = this.vertexCount;
    const pts = [p0, p1, p2, p3];
    for (let i = 0; i < 4; i++) {
      const p = pts[i];
      this.pushVertex(p[0], p[1], p[2], nx, ny, nz, color, uvs ? uvs[i] : DEFAULT_UV);
    }
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /** 添加单个三角面（逆时针绕序，自动计算法线）。 */
  addTriFace(
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    color: RGB,
    uvs?: readonly (readonly [number, number])[],
  ): void {
    const ux = p1[0] - p0[0];
    const uy = p1[1] - p0[1];
    const uz = p1[2] - p0[2];
    const vx = p2[0] - p0[0];
    const vy = p2[1] - p0[1];
    const vz = p2[2] - p0[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    const base = this.vertexCount;
    const pts = [p0, p1, p2];
    for (let i = 0; i < 3; i++) {
      const p = pts[i];
      this.pushVertex(p[0], p[1], p[2], nx, ny, nz, color, uvs ? uvs[i] : DEFAULT_UV);
    }
    this.idx.push(base, base + 1, base + 2);
  }

  /**
   * 低面数盒体：按可见面掩码输出（每面 2 tris），默认保留顶/前/后/左右并跳过贴地底面。
   */
  addBoxFaces(
    cx: number,
    cy: number,
    cz: number,
    sx: number,
    sy: number,
    sz: number,
    color: RGB,
    faces: {
      top?: boolean;
      bottom?: boolean;
      front?: boolean;
      back?: boolean;
      left?: boolean;
      right?: boolean;
    } = {},
  ): void {
    const f = { top: true, bottom: false, front: true, back: true, left: true, right: true, ...faces };
    const hx = sx / 2;
    const hy = sy / 2;
    const hz = sz / 2;
    const x0 = cx - hx;
    const x1 = cx + hx;
    const y0 = cy - hy;
    const y1 = cy + hy;
    const z0 = cz - hz;
    const z1 = cz + hz;
    if (f.right) this.addQuadFace([x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], color);
    if (f.left) this.addQuadFace([x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], color);
    if (f.top) this.addQuadFace([x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], color);
    if (f.bottom) this.addQuadFace([x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], color);
    if (f.front) this.addQuadFace([x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], color);
    if (f.back) this.addQuadFace([x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], color);
  }

  /** 四棱锥柱帽（4 个三角面，无底面；底面四角 (x0,z1)→(x1,z1)→(x1,z0)→(x0,z0)）。 */
  addPyramidCap(cx: number, baseY: number, cz: number, half: number, height: number, color: RGB): void {
    const x0 = cx - half;
    const x1 = cx + half;
    const z0 = cz - half;
    const z1 = cz + half;
    const apex: [number, number, number] = [cx, baseY + height, cz];
    const c0: [number, number, number] = [x0, baseY, z1];
    const c1: [number, number, number] = [x1, baseY, z1];
    const c2: [number, number, number] = [x1, baseY, z0];
    const c3: [number, number, number] = [x0, baseY, z0];
    this.addTriFace(c0, c1, apex, color);
    this.addTriFace(c1, c2, apex, color);
    this.addTriFace(c2, c3, apex, color);
    this.addTriFace(c3, c0, apex, color);
  }

  addTube(
    points: THREE.Vector3[],
    radii: number[],
    radial: number,
    color: RGB,
    uv: readonly [number, number] = DEFAULT_UV,
  ): void {
    const base = this.vertexCount;
    const ringCount = points.length;
    const up = new THREE.Vector3(0, 1, 0);
    const tangent = new THREE.Vector3();
    const ref = new THREE.Vector3();
    const side = new THREE.Vector3();
    const nrm = new THREE.Vector3();
    const dir = new THREE.Vector3();
    const p = new THREE.Vector3();
    for (let i = 0; i < ringCount; i++) {
      const prev = points[Math.max(0, i - 1)];
      const next = points[Math.min(ringCount - 1, i + 1)];
      tangent.subVectors(next, prev);
      if (tangent.lengthSq() < 1e-8) tangent.set(0, 1, 0);
      tangent.normalize();
      if (Math.abs(tangent.y) > 0.92) ref.set(1, 0, 0);
      else ref.copy(up);
      side.crossVectors(tangent, ref).normalize();
      nrm.crossVectors(side, tangent).normalize();
      const r = radii[Math.min(i, radii.length - 1)];
      for (let j = 0; j < radial; j++) {
        const a = (j / radial) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        dir.set(
          nrm.x * ca + side.x * sa,
          nrm.y * ca + side.y * sa,
          nrm.z * ca + side.z * sa,
        ).normalize();
        p.copy(points[i]).addScaledVector(dir, r);
        this.pushVertex(p.x, p.y, p.z, dir.x, dir.y, dir.z, color, uv);
      }
    }
    for (let i = 0; i < ringCount - 1; i++) {
      for (let j = 0; j < radial; j++) {
        const j1 = (j + 1) % radial;
        const a = base + i * radial + j;
        const b = base + i * radial + j1;
        const c = base + (i + 1) * radial + j1;
        const d = base + (i + 1) * radial + j;
        this.idx.push(a, b, c, a, c, d);
      }
    }
  }

  toGeometry(): THREE.BufferGeometry {
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geom.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geom.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    geom.setIndex(this.idx);
    geom.computeBoundingSphere();
    return geom;
  }

  get triangles(): number {
    return this.idx.length / 3;
  }
}

const UNIT_BOX = new THREE.BoxGeometry(1, 1, 1);

function coneAt(
  b: FurnitureBuilder,
  x: number,
  y: number,
  z: number,
  radius: number,
  height: number,
  radial: number,
  color: RGB,
  openEnded = true,
): void {
  const cone = new THREE.ConeGeometry(radius, height, radial, 1, openEnded);
  _tmpMat.makeTranslation(x, y, z);
  b.add(cone, _tmpMat, color);
  cone.dispose();
}

/**
 * 路灯灯头深色外框环：围绕发光透镜的矩形深色灯框（底面 + 外立面），
 * 从街面仰视时在暖色透镜四周形成清晰的深色 housing framing，避免黄昏整灯读成纯白团。
 */
function addBezelRing(
  b: FurnitureBuilder,
  cx: number,
  cyTop: number,
  cz: number,
  outerX: number,
  outerZ: number,
  innerX: number,
  innerZ: number,
  thickness: number,
  color: RGB,
): void {
  const yb = cyTop - thickness;
  // 底面（法线 -Y，从街面仰视可见）
  const bottom = (x0: number, x1: number, z0: number, z1: number): void => {
    b.addQuadFace(
      [cx + x1, yb, cz + z1],
      [cx + x0, yb, cz + z1],
      [cx + x0, yb, cz + z0],
      [cx + x1, yb, cz + z0],
      color,
    );
  };
  bottom(-outerX, outerX, innerZ, outerZ);
  bottom(-outerX, outerX, -outerZ, -innerZ);
  bottom(innerX, outerX, -innerZ, innerZ);
  bottom(-outerX, -innerX, -innerZ, innerZ);
  // 外立面（法线朝外）
  b.addQuadFace(
    [cx - outerX, yb, cz + outerZ],
    [cx + outerX, yb, cz + outerZ],
    [cx + outerX, cyTop, cz + outerZ],
    [cx - outerX, cyTop, cz + outerZ],
    color,
  );
  b.addQuadFace(
    [cx + outerX, yb, cz - outerZ],
    [cx - outerX, yb, cz - outerZ],
    [cx - outerX, cyTop, cz - outerZ],
    [cx + outerX, cyTop, cz - outerZ],
    color,
  );
  b.addQuadFace(
    [cx + outerX, yb, cz + outerZ],
    [cx + outerX, yb, cz - outerZ],
    [cx + outerX, cyTop, cz - outerZ],
    [cx + outerX, cyTop, cz + outerZ],
    color,
  );
  b.addQuadFace(
    [cx - outerX, yb, cz - outerZ],
    [cx - outerX, yb, cz + outerZ],
    [cx - outerX, cyTop, cz + outerZ],
    [cx - outerX, cyTop, cz - outerZ],
    color,
  );
}

// ---------------------------------------------------------------------------
// 共享材质与通用实例化
// ---------------------------------------------------------------------------

let sharedFurnitureMaterial: THREE.MeshStandardMaterial | null = null;

/** 全部静态街道家具共用的顶点色标准材质（只创建一次） */
export function getFurnitureMaterial(): THREE.MeshStandardMaterial {
  if (!sharedFurnitureMaterial) {
    sharedFurnitureMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.72,
      metalness: 0.12,
    });
  }
  return sharedFurnitureMaterial;
}

// ---------------------------------------------------------------------------
// 路灯 LED 发光材质（暖色灯罩/灯盘自动发光，黄昏呈 HDR 暖光）
// ---------------------------------------------------------------------------

/**
 * 黄昏强度斜坡（归一化）：0 = 午后完全关闭，0.38 = 金辉微亮，1.0 = 黄昏满亮。
 * 由 main.ts 的 applyTimeOfDay 通过 setStreetLampGlow() 驱动，
 * 同时联动路灯灯罩、地面光斑/光锥、信号灯与候车亭灯箱。
 */
let currentStreetLampRamp = 0;

/**
 * 路灯发光色：暖琥珀钠灯（sRGB max channel = 232 ≤ 235）。
 * Wave 10：原 0xffe0b0（暖白，R=255）在 ACES + bloom 下灯头冲成奶白 247 →
 * 统一压到暖琥珀，与灯罩 / 透镜 / 遮罩暖元同色系。
 */
const LAMP_EMISSIVE_HEX = 0xe8c896;
/**
 * 黄昏满亮时发光强度：1.5（原 3.6 × 暖白在 Shot 21 把灯头推到峰值 247 奶白）。
 * 新暖琥珀发光色 × 1.5 在黄昏曝光 0.8 下经 ACES 音调映射峰值通道 ≤ ~232，
 * 保留暖色灯笼读感与轻微光晕，但不再过曝成奶白团。
 */
const LAMP_EMISSIVE_DUSK_INTENSITY = 1.5;

/**
 * 灯头 LED 发光强度曲线（ramp^1.6）：
 *   0    → 午后 0（不发光）；
 *   0.38 → 黄金时刻 ≈ 0.32（暖琥珀灯头柔和点亮，不再读成奶白发光碗）；
 *   1.0  → 黄昏 1.5（暖琥珀灯头，峰值通道 ≤ ~232，远低于旧 247 奶白峰值）。
 */
function lampHeadEmissiveIntensity(ramp: number): number {
  return Math.pow(clamp(ramp, 0, 1), 1.6) * LAMP_EMISSIVE_DUSK_INTENSITY;
}

/** 公交候车亭线路灯箱：午后基础强度 + 黄昏 HDR 提亮量（满亮 ≈ 4.25，灯箱区域 linear ≈ 1.7） */
const BUS_SHELTER_BASE_EMISSIVE = 0.45;
const BUS_SHELTER_DUSK_EMISSIVE_BOOST = 3.8;

let sharedStreetLampGlowMask: THREE.DataTexture | null = null;

/**
 * 4×1 最近邻发光遮罩（线性空间）：
 *   texel 0 = 黑（不发光，DEFAULT_UV 命中）
 *   texel 1 = 暖琥珀（灯罩壳体，LAMP_BODY_GLOW_UV 命中）
 *   texel 2 = 暖琥珀（预留）
 *   texel 3 = 暖琥珀（透镜 / 腰线，GLOW_UV 命中）
 * Wave 10：亮元由 255 纯白收进暖琥珀（max channel ≤ 232），避免发光纹理本身把灯头推向奶白 247。
 */
function getStreetLampGlowMask(): THREE.DataTexture {
  if (!sharedStreetLampGlowMask) {
    const data = new Uint8Array([
      0, 0, 0, 255,
      214, 194, 164, 255,
      228, 202, 160, 255,
      232, 204, 158, 255,
    ]);
    const tex = new THREE.DataTexture(data, 4, 1, THREE.RGBAFormat);
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    sharedStreetLampGlowMask = tex;
  }
  return sharedStreetLampGlowMask;
}

let sharedGuardrailMaterial: THREE.MeshStandardMaterial | null = null;

/** 护栏专用顶点色材质：略高于通用材质的粗糙度 / 更低的金属度，避免日光下白色烤漆泛出亮白条纹 */
function getGuardrailMaterial(): THREE.MeshStandardMaterial {
  if (!sharedGuardrailMaterial) {
    sharedGuardrailMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.68,
      metalness: 0.12,
    });
  }
  return sharedGuardrailMaterial;
}

let sharedStreetLampMaterial: THREE.MeshStandardMaterial | null = null;

/**
 * 路灯专用顶点色材质：与共享街道家具材质同参数，额外带暖色 LED 发光遮罩。
 * 灯罩壳体（LAMP_BODY_GLOW_UV）与透镜 / 腰线（GLOW_UV）在黄昏发出 HDR 暖光，
 * 午后 emissiveIntensity = 0（不发光）；其余顶点采样黑色不发光。
 */
export function getStreetLampMaterial(): THREE.MeshStandardMaterial {
  if (!sharedStreetLampMaterial) {
    sharedStreetLampMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.58,
      metalness: 0.18,
      emissive: new THREE.Color(LAMP_EMISSIVE_HEX),
      emissiveIntensity: lampHeadEmissiveIntensity(currentStreetLampRamp),
      emissiveMap: getStreetLampGlowMask(),
    });
  }
  return sharedStreetLampMaterial;
}

/**
 * 路灯黄昏光晕材质（加法混合、depthWrite=false、零阴影成本，单材质单 Draw Call，FrontSide）：
 * 同一套几何里合并了（按 aKind 区分）
 *  - 0：车行道主光斑（径向柔和衰减，贴沥青路面 y = 0.035，沿灯臂方向铺到车行道上）；
 *  - 1：灯头到地面的柔和体积光锥（单面外壁、低强度 0.025、上下两端淡出到 0，
 *       顶部在灯头下方渐隐，绝不把黄昏暗天洗亮）；
 *  - 2：人行道小光斑（贴人行道砖面 y = 0.168，围绕灯杆底座）。
 * 午后（ramp = 0）材质整体不可见，零绘制开销；金辉只有 ~14% 余量，黄昏满亮。
 */
let sharedStreetLampDuskMaterial: THREE.ShaderMaterial | null = null;

function getStreetLampDuskMaterial(): THREE.ShaderMaterial {
  if (!sharedStreetLampDuskMaterial) {
    const drive = currentStreetLampRamp * currentStreetLampRamp;
    sharedStreetLampDuskMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0xffc98a) },
        uOpacity: { value: drive },
      },
      vertexShader: `
        attribute float aKind;
        attribute float aFade;
        varying vec2 vUv;
        varying float vKind;
        varying float vFade;
        varying vec3 vWorldPos;
        varying vec3 vWorldNormal;
        void main() {
          vUv = uv;
          vKind = aKind;
          vFade = aFade;
          vec4 worldPos = modelMatrix * instanceMatrix * vec4( position, 1.0 );
          vWorldPos = worldPos.xyz;
          vWorldNormal = normalize( mat3( modelMatrix ) * mat3( instanceMatrix ) * normal );
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: `
        uniform vec3 uColor;
        uniform float uOpacity;
        varying vec2 vUv;
        varying float vKind;
        varying float vFade;
        varying vec3 vWorldPos;
        varying vec3 vWorldNormal;
        void main() {
          float a;
          if ( vKind < 0.5 ) {
            // 车行道主光斑（aKind = 0）：中心暖亮、边缘平滑衰减到 0
            vec2 d = vUv * 2.0 - 1.0;
            float fall = max( 0.0, 1.0 - length( d ) );
            a = fall * fall * ( 0.72 + 0.28 * fall ) * 0.52;
          } else if ( vKind < 1.5 ) {
            // 体积光锥（aKind = 1）：剪影边缘按视角余弦软化；
            // 单面渲染（FrontSide）+ 低强度 0.025：较 Wave 2 的 0.095 × 双面（≈0.19）降低约 7.6×，
            // 只留一柱淡淡的光雾，不再把黄昏暗天洗成灰白三角
            // vFade：0 底部地面 → 1 顶部灯头；上下两端都平滑淡出到 0，
            // 尤其顶部在灯头下方渐隐到 0 → 锥顶永不贴着暗天形成亮光晕
            vec3 N = normalize( vWorldNormal );
            vec3 V = normalize( cameraPosition - vWorldPos );
            float facing = abs( dot( N, V ) );
            float edge = smoothstep( 0.0, 0.6, facing );
            float f = clamp( vFade, 0.0, 1.0 );
            float vertical = smoothstep( 0.0, 0.30, f ) * ( 1.0 - smoothstep( 0.52, 0.92, f ) );
            a = edge * vertical * 0.025;
          } else {
            // 人行道小光斑（aKind = 2）：尺寸更小、强度略低于车行道主光斑
            vec2 d = vUv * 2.0 - 1.0;
            float fall = max( 0.0, 1.0 - length( d ) );
            a = fall * fall * ( 0.72 + 0.28 * fall ) * 0.34;
          }
          float alpha = a * uOpacity;
          if ( alpha < 0.002 ) discard;
          gl_FragColor = vec4( uColor, alpha );
          #include <colorspace_fragment>
        }
      `,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: true,
      // 光斑与地面贴得很近：负 polygonOffset 让光池稳定压过路面 / 砖缝，不产生 z-fight
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      // 单面（FrontSide）：光锥只画外壁（外向绕序），不双壁叠加 → 天空不再被洗亮；
      // 光锥底面朝下为背面不可见，但底面处 vFade = 0 本就透明；地面光斑（aKind 0 / 2）
      // 法线朝上、逆时针绕序，俯视时是正面，照常渲染
      side: THREE.FrontSide,
      fog: false,
      toneMapped: false,
    });
    sharedStreetLampDuskMaterial.visible = currentStreetLampRamp > 0.001;
  }
  return sharedStreetLampDuskMaterial;
}

/** 黄昏斜坡监听器（信号灯等按实例独立维护材质的系统在此登记） */
type DuskRampListener = (ramp: number) => void;
const streetLampDuskListeners = new Set<DuskRampListener>();

/**
 * 调节路灯黄昏发光强度（归一化斜坡）：
 *   0    → 午后：路灯完全不发光，光斑/光锥隐藏；
 *   0.38 → 金辉：灯头柔和暖光，地面光斑 / 光锥极淡（ramp² ≈ 14%）；
 *   1.0  → 黄昏：灯头暖琥珀光（峰值通道经 ACES ≤ ~232，不冲白），地面暖色光池满亮。
 */
export function setStreetLampGlow(intensity: number): void {
  const ramp = Number.isFinite(intensity) ? clamp(intensity, 0, 1) : 0;
  currentStreetLampRamp = ramp;

  getStreetLampMaterial().emissiveIntensity = lampHeadEmissiveIntensity(ramp);

  if (sharedBusShelterMaterial) {
    sharedBusShelterMaterial.emissiveIntensity =
      BUS_SHELTER_BASE_EMISSIVE + ramp * BUS_SHELTER_DUSK_EMISSIVE_BOOST;
  }

  const duskMat = getStreetLampDuskMaterial();
  duskMat.uniforms.uOpacity.value = ramp * ramp;
  duskMat.visible = ramp > 0.001;

  for (const listener of streetLampDuskListeners) listener(ramp);
}

// ---------------------------------------------------------------------------
// 公交候车亭图集材质（背光线路图灯箱：“鱼台 1路·孝贤广场—人民商场”）
// ---------------------------------------------------------------------------

const BUS_ATLAS_W = 1024;
const BUS_ATLAS_H = 512;
/** 线路图灯箱在图集中的像素区域；左侧 0..160 为不贴图的纯白区（默认 UV 落在其中） */
const BUS_BOARD_RECT = { x: 160, y: 40, w: 864, h: 432 };
const BUS_BOARD_UV = {
  u0: BUS_BOARD_RECT.x / BUS_ATLAS_W,
  u1: 1,
  vTop: 1 - BUS_BOARD_RECT.y / BUS_ATLAS_H,
  vBottom: 1 - (BUS_BOARD_RECT.y + BUS_BOARD_RECT.h) / BUS_ATLAS_H,
};

const BUS_FONT_STACK =
  '"PingFang SC","Microsoft YaHei","Noto Sans SC","Source Han Sans SC",Arial,sans-serif';

function fallbackBusTextures(): { map: THREE.Texture; emissiveMap: THREE.Texture } {
  // Wave 12：回退纹理白底 clamp 到象牙白 240,242,244（≤245，零 255 纯白像素）
  const white = new Uint8Array([240, 242, 244, 255]);
  const map = new THREE.DataTexture(white, 1, 1);
  map.needsUpdate = true;
  const black = new Uint8Array([0, 0, 0, 255]);
  const emissiveMap = new THREE.DataTexture(black, 1, 1);
  emissiveMap.needsUpdate = true;
  return { map, emissiveMap };
}

function createBusShelterAtlas(): { map: THREE.Texture; emissiveMap: THREE.Texture } {
  if (typeof document === 'undefined') return fallbackBusTextures();
  const canvas = document.createElement('canvas');
  canvas.width = BUS_ATLAS_W;
  canvas.height = BUS_ATLAS_H;
  const ctx = canvas.getContext('2d');
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = BUS_ATLAS_W;
  maskCanvas.height = BUS_ATLAS_H;
  const mctx = maskCanvas.getContext('2d');
  if (!ctx || !mctx) return fallbackBusTextures();

  const { x: X, y: Y, w: W, h: H } = BUS_BOARD_RECT;

  // --- 彩色图集：整张先铺象牙白 240,242,244（Wave 12：clamp ≤245，替代原 #ffffff 纯白底） ---
  ctx.fillStyle = '#f0f2f4';
  ctx.fillRect(0, 0, BUS_ATLAS_W, BUS_ATLAS_H);

  // 背光灯箱底色（冷白 → 淡蓝渐变；Wave 12 全部通道 clamp ≤244）
  const grad = ctx.createLinearGradient(X, Y, X, Y + H);
  grad.addColorStop(0, '#e9f1f4');
  grad.addColorStop(0.55, '#dfeaf2');
  grad.addColorStop(1, '#d0e2ee');
  ctx.fillStyle = grad;
  ctx.fillRect(X, Y, W, H);

  // 国标蓝边框
  ctx.strokeStyle = '#15529e';
  ctx.lineWidth = 10;
  ctx.strokeRect(X + 5, Y + 5, W - 10, H - 10);

  // 顶部蓝色标题条 + 圆形站徽
  ctx.fillStyle = '#15529e';
  ctx.fillRect(X + 10, Y + 10, W - 20, 74);
  ctx.beginPath();
  ctx.arc(X + 54, Y + 47, 24, 0, Math.PI * 2);
  ctx.fillStyle = '#f0f2f4';
  ctx.fill();
  ctx.fillStyle = '#15529e';
  ctx.font = `bold 26px ${BUS_FONT_STACK}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('鱼', X + 54, Y + 48);

  ctx.fillStyle = '#f0f2f4';
  ctx.textAlign = 'left';
  ctx.font = `bold 34px ${BUS_FONT_STACK}`;
  ctx.fillText('鱼台公交 · 线路导乘', X + 92, Y + 48);
  ctx.textAlign = 'right';
  ctx.font = `bold 42px ${BUS_FONT_STACK}`;
  ctx.fillText('1路', X + W - 28, Y + 49);

  // 主线路线名：“鱼台 1 路 · 孝贤广场 — 人民商场”
  const routeTitle = '鱼台 1 路 · 孝贤广场 — 人民商场';
  let titleFont = 46;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#0d2f5c';
  ctx.font = `bold ${titleFont}px ${BUS_FONT_STACK}`;
  while (ctx.measureText(routeTitle).width > W - 64 && titleFont > 26) {
    titleFont -= 2;
    ctx.font = `bold ${titleFont}px ${BUS_FONT_STACK}`;
  }
  ctx.fillText(routeTitle, X + 30, Y + 136);

  ctx.fillStyle = '#426488';
  ctx.font = `600 20px ${BUS_FONT_STACK}`;
  ctx.fillText('鱼台县城乡公交 · 城区环线', X + 30, Y + 172);

  // 站点走线 + 站点圆点 + 站名
  const stops = ['孝贤广场', '湖陵二路', '老汽车站', '鱼台一中', '观鱼大道', '人民商场'];
  const lineY = Y + 272;
  const x0 = X + 58;
  const x1 = X + W - 58;
  ctx.strokeStyle = '#1a5fae';
  ctx.lineWidth = 8;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(x0, lineY);
  ctx.lineTo(x1, lineY);
  ctx.stroke();
  ctx.textAlign = 'center';
  for (let i = 0; i < stops.length; i++) {
    const cx = x0 + ((x1 - x0) * i) / (stops.length - 1);
    ctx.beginPath();
    ctx.arc(cx, lineY, 13, 0, Math.PI * 2);
    ctx.fillStyle = i === 0 || i === stops.length - 1 ? '#15529e' : '#f0f2f4';
    ctx.fill();
    ctx.lineWidth = 5;
    ctx.strokeStyle = '#15529e';
    ctx.stroke();
    ctx.fillStyle = '#12365f';
    ctx.font = `600 20px ${BUS_FONT_STACK}`;
    ctx.fillText(stops[i], cx, lineY + 38);
  }

  // 底部运营信息条
  ctx.fillStyle = '#15529e';
  ctx.fillRect(X + 30, Y + H - 70, 186, 40);
  ctx.fillStyle = '#f0f2f4';
  ctx.font = `bold 22px ${BUS_FONT_STACK}`;
  ctx.textAlign = 'left';
  ctx.fillText('票价 1 元', X + 58, Y + H - 49);
  ctx.fillStyle = '#234c78';
  ctx.font = `600 22px ${BUS_FONT_STACK}`;
  ctx.textAlign = 'right';
  ctx.fillText('首班 06:30 · 末班 20:30', X + W - 30, Y + H - 49);

  // --- 自发光遮罩：只有灯箱区域发光，印刷文字/走线处压暗 ---
  mctx.fillStyle = '#000000';
  mctx.fillRect(0, 0, BUS_ATLAS_W, BUS_ATLAS_H);
  mctx.fillStyle = '#b4c3d2';
  mctx.fillRect(X, Y, W, H);
  mctx.fillStyle = '#42576e';
  mctx.fillRect(X + 10, Y + 10, W - 20, 74);
  mctx.strokeStyle = '#000000';
  mctx.lineWidth = 10;
  mctx.strokeRect(X + 5, Y + 5, W - 10, H - 10);
  mctx.fillStyle = '#000000';
  mctx.font = `bold ${titleFont}px ${BUS_FONT_STACK}`;
  mctx.textAlign = 'left';
  mctx.textBaseline = 'middle';
  mctx.fillText(routeTitle, X + 30, Y + 136);
  mctx.fillRect(X + 30, Y + 162, 280, 20);
  mctx.strokeStyle = '#000000';
  mctx.lineWidth = 8;
  mctx.lineCap = 'round';
  mctx.beginPath();
  mctx.moveTo(x0, lineY);
  mctx.lineTo(x1, lineY);
  mctx.stroke();
  for (let i = 0; i < stops.length; i++) {
    const cx = x0 + ((x1 - x0) * i) / (stops.length - 1);
    mctx.beginPath();
    mctx.arc(cx, lineY, 16, 0, Math.PI * 2);
    mctx.fillStyle = '#000000';
    mctx.fill();
    mctx.fillRect(cx - 44, lineY + 24, 88, 24);
  }
  mctx.fillRect(X + 30, Y + H - 70, 186, 40);
  mctx.fillRect(X + W - 320, Y + H - 64, 290, 28);

  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.ClampToEdgeWrapping;
  map.wrapT = THREE.ClampToEdgeWrapping;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.anisotropy = 4;
  map.needsUpdate = true;

  const emissiveMap = new THREE.CanvasTexture(maskCanvas);
  emissiveMap.wrapS = THREE.ClampToEdgeWrapping;
  emissiveMap.wrapT = THREE.ClampToEdgeWrapping;
  emissiveMap.minFilter = THREE.LinearMipmapLinearFilter;
  emissiveMap.magFilter = THREE.LinearFilter;
  emissiveMap.needsUpdate = true;

  return { map, emissiveMap };
}

let sharedBusShelterMaterial: THREE.MeshStandardMaterial | null = null;

/** 公交候车亭专用顶点色材质（带背光线路图图集 + 轻量自发光遮罩） */
export function getBusShelterMaterial(): THREE.MeshStandardMaterial {
  if (!sharedBusShelterMaterial) {
    const { map, emissiveMap } = createBusShelterAtlas();
    sharedBusShelterMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.52,
      metalness: 0.18,
      map,
      emissive: new THREE.Color(0xd6e4f0),
      emissiveIntensity:
        BUS_SHELTER_BASE_EMISSIVE + currentStreetLampRamp * BUS_SHELTER_DUSK_EMISSIVE_BOOST,
      emissiveMap,
    });
  }
  return sharedBusShelterMaterial;
}

export interface FurnitureDuskGlow {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
}

export interface FurnitureKit {
  geometry: THREE.BufferGeometry;
  material: THREE.MeshStandardMaterial;
  triangles: number;
  /** 沿折线成排铺设时的模数长度（米） */
  moduleLength?: number;
  /**
   * 可选黄昏光晕层（路灯地面暖色光斑 + 柔和体积光锥）：
   * 与主体实例共享同一批变换矩阵，作为额外 1 个 Draw Call 挂载；午后材质不可见、零开销。
   */
  duskGlow?: FurnitureDuskGlow;
}

export interface FurniturePlacement {
  x: number;
  z: number;
  y?: number;
  /** 绕 Y 轴旋转（弧度） */
  rotation?: number;
  scale?: number;
}

export interface InstancedFurniture {
  mesh: THREE.InstancedMesh;
  count: number;
  stats: {
    instances: number;
    trianglesPerInstance: number;
    triangles: number;
    drawCalls: number;
  };
  dispose(): void;
}

export interface FurnitureInstancesOptions {
  /** 自定义几何 kit（不传则用各工厂默认 kit） */
  kit?: FurnitureKit;
  name?: string;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

function composePlacement(pl: FurniturePlacement, out: THREE.Matrix4): THREE.Matrix4 {
  const sc = pl.scale ?? 1;
  _tmpEuler.set(0, pl.rotation ?? 0, 0);
  _tmpQuat.setFromEuler(_tmpEuler);
  _tmpPos.set(pl.x, pl.y ?? 0, pl.z);
  _tmpScale.set(sc, sc, sc);
  return out.compose(_tmpPos, _tmpQuat, _tmpScale);
}

/**
 * Wave 11：即使上游按旧策略传入 castShadow:false，也强制参与平行光阴影通道的街道家具网格。
 * 只包含杆件 / 箱体 / 街角小件（灯杆、配电箱、垃圾桶、垃圾斗、快递柜、早点摊、挡车石球、长椅），
 * 不包含 5.6k 护栏 / 石望柱 / 树池等大实例数网格，避免阴影通道三角形膨胀。
 */
const FORCED_CAST_SHADOW_FURNITURE_NAMES = new Set([
  'lamps-double-arm',
  'lamps-single-arm',
  'distribution-boxes',
  'trash-bins',
  'green-dumpsters',
  'courier-lockers',
  'vendor-stalls',
  'stone-bollards',
  'park-benches',
  'jing-guardrail-median',
  'jing-guardrail-bike-lane',
]);

/** 用共享几何 + 共享材质批量实例化街道家具（1 个 Draw Call） */
export function createFurnitureInstances(
  kit: FurnitureKit,
  placements: FurniturePlacement[],
  options: { name?: string; castShadow?: boolean; receiveShadow?: boolean } = {},
): InstancedFurniture {
  const count = placements.length;
  const mesh = new THREE.InstancedMesh(
    kit.geometry,
    kit.material,
    Math.max(1, count),
  );
  if (options.name) mesh.name = options.name;
  mesh.frustumCulled = false;
  // Wave 11：灯杆 / 配电箱 / 垃圾桶 / 挡车石球等必须投射清晰阴影（Shots 08 & 13 P2）
  mesh.castShadow =
    (options.castShadow ?? false) ||
    FORCED_CAST_SHADOW_FURNITURE_NAMES.has(options.name ?? '');
  mesh.receiveShadow = options.receiveShadow ?? false;
  const duskGlow = kit.duskGlow;
  let glowMesh: THREE.InstancedMesh | null = null;
  if (duskGlow && count > 0) {
    glowMesh = new THREE.InstancedMesh(duskGlow.geometry, duskGlow.material, count);
    glowMesh.name = options.name ? `${options.name}-dusk-glow` : 'furniture-dusk-glow';
    glowMesh.frustumCulled = false;
    glowMesh.castShadow = false;
    glowMesh.receiveShadow = false;
    // 加法混合光晕最后绘制（仍受深度测试遮挡，但不写深度、不参与阴影）
    glowMesh.renderOrder = 2;
  }
  for (let i = 0; i < count; i++) {
    composePlacement(placements[i], _tmpMat);
    mesh.setMatrixAt(i, _tmpMat);
    if (glowMesh) glowMesh.setMatrixAt(i, _tmpMat);
  }
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  if (glowMesh) {
    glowMesh.count = count;
    glowMesh.instanceMatrix.needsUpdate = true;
    mesh.add(glowMesh);
  }
  return {
    mesh,
    count,
    stats: {
      instances: count,
      trianglesPerInstance: kit.triangles,
      triangles: count * kit.triangles,
      drawCalls: 1,
    },
    dispose(): void {
      if (glowMesh) {
        glowMesh.removeFromParent();
        glowMesh.dispose();
        duskGlow?.geometry.dispose();
      }
      mesh.dispose();
      mesh.removeFromParent();
    },
  };
}

// ---------------------------------------------------------------------------
// 沿折线按模数铺设
// ---------------------------------------------------------------------------

export type PolylinePoint = [number, number];

function polylineLength(points: PolylinePoint[]): number {
  let acc = 0;
  for (let i = 0; i < points.length - 1; i++) {
    acc += Math.hypot(points[i + 1][0] - points[i][0], points[i + 1][1] - points[i][1]);
  }
  return acc;
}

function samplePolyline(
  points: PolylinePoint[],
  d: number,
): { x: number; z: number; tx: number; tz: number } {
  let acc = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const x0 = points[i][0];
    const z0 = points[i][1];
    const x1 = points[i + 1][0];
    const z1 = points[i + 1][1];
    const seg = Math.hypot(x1 - x0, z1 - z0);
    if (seg < 1e-6) continue;
    if (d <= acc + seg || i === points.length - 2) {
      const t = clamp((d - acc) / seg, 0, 1);
      return {
        x: x0 + (x1 - x0) * t,
        z: z0 + (z1 - z0) * t,
        tx: (x1 - x0) / seg,
        tz: (z1 - z0) / seg,
      };
    }
    acc += seg;
  }
  const last = points[points.length - 1];
  return { x: last[0], z: last[1], tx: 0, tz: 1 };
}

/**
 * 沿折线每 spacing 米生成一个模组中心点与朝向。
 * 模组本地 +X 轴对齐折线切向：yaw = atan2(-tz, tx)。
 */
function layoutModulesAlongPolyline(
  points: PolylinePoint[],
  spacing: number,
  closed = false,
): Array<{ x: number; z: number; yaw: number }> {
  let pts = points.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (pts.length < 2) return [];
  if (closed) {
    const a = pts[0];
    const b = pts[pts.length - 1];
    if (Math.hypot(a[0] - b[0], a[1] - b[1]) > 1e-4) pts = [...pts, [a[0], a[1]]];
  }
  const total = polylineLength(pts);
  const count = Math.floor(total / spacing);
  const out: Array<{ x: number; z: number; yaw: number }> = [];
  for (let k = 0; k < count; k++) {
    const d = (k + 0.5) * spacing;
    const s = samplePolyline(pts, d);
    out.push({ x: s.x, z: s.z, yaw: Math.atan2(-s.tz, s.tx) });
  }
  return out;
}

export interface RunOptions {
  /** 模数间距（米），默认取 kit.moduleLength 或 2.0 */
  spacing?: number;
  closed?: boolean;
  y?: number;
  kit?: FurnitureKit;
  castShadow?: boolean;
  name?: string;
}

export interface FurnitureRun {
  mesh: THREE.InstancedMesh;
  count: number;
  stats: {
    modules: number;
    trianglesPerModule: number;
    triangles: number;
    drawCalls: number;
  };
  dispose(): void;
}

function createModuleRun(
  kit: FurnitureKit,
  points: PolylinePoint[],
  options: RunOptions,
  defaultName: string,
): FurnitureRun {
  const spacing = options.spacing ?? kit.moduleLength ?? 2.0;
  const layout = layoutModulesAlongPolyline(points, spacing, options.closed ?? false);
  const count = layout.length;
  const mesh = new THREE.InstancedMesh(kit.geometry, kit.material, Math.max(1, count));
  mesh.name = options.name ?? defaultName;
  mesh.frustumCulled = false;
  mesh.castShadow = options.castShadow ?? false;
  mesh.receiveShadow = false;
  const y = options.y ?? 0;
  for (let i = 0; i < count; i++) {
    const m = layout[i];
    _tmpEuler.set(0, m.yaw, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(m.x, y, m.z);
    _tmpScale.set(1, 1, 1);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    mesh.setMatrixAt(i, _tmpMat);
  }
  mesh.count = count;
  mesh.instanceMatrix.needsUpdate = true;
  return {
    mesh,
    count,
    stats: {
      modules: count,
      trianglesPerModule: kit.triangles,
      triangles: count * kit.triangles,
      drawCalls: 1,
    },
    dispose(): void {
      mesh.dispose();
      mesh.removeFromParent();
    },
  };
}

// ===========================================================================
// 1. 白色京式机非隔离护栏（模组 2.0 m）
// ===========================================================================

export const GUARDRAIL_MODULE_LENGTH = 2.0;

/**
 * 构建单节 2.0 m 白色京式护栏（倒 U 型拱形花纹 + 立柱底座），本地 X 方向延伸。
 * 低面数优化：6,757 节实例合计面数从 224 tris/节（1.51M）降至 60 tris/节（0.41M），
 * 通过只输出可见面（省去贴地面/端面）并把细碎花纹合并为通高竖条，在街景尺度下观感一致。
 */
export function buildGuardrailKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const enamel: RGB = rgb(0xc3c7ca);
  const enamelShade: RGB = rgb(0xa9aeb3);
  const concrete: RGB = rgb(0x9b9d95);

  // 混凝土底座：顶面 + 四侧 = 10 tris（略去贴地底面）
  b.addBoxFaces(0, 0.055, 0, 0.34, 0.11, 0.34, concrete, {
    top: true,
    bottom: false,
    front: true,
    back: true,
    left: true,
    right: true,
  });
  // 立柱：仅 4 个侧面 = 8 tris（上下分别被柱帽与底座遮挡）
  b.addBoxFaces(0, 0.635, 0, 0.085, 1.03, 0.085, enamel, {
    top: false,
    bottom: false,
    front: true,
    back: true,
    left: true,
    right: true,
  });
  // 柱帽四棱锥：4 个三角面 = 4 tris
  b.addPyramidCap(0, 1.145, 0, 0.075, 0.13, enamel);

  // 上 / 中 / 下三道横梁：顶面 + 前后侧面 = 3 × 6 tris（相邻模组首尾相接，省去端面与底面）
  const railFaces = { top: true, bottom: false, front: true, back: true, left: false, right: false };
  b.addBoxFaces(0, 1.07, 0, 2.0, 0.065, 0.06, enamel, railFaces);
  b.addBoxFaces(0, 0.84, 0, 2.0, 0.04, 0.045, enamelShade, railFaces);
  b.addBoxFaces(0, 0.17, 0, 2.0, 0.045, 0.04, enamel, railFaces);

  // 竖向栅条（原三竖条 + 两组 ∩ 拱形花纹简化为 5 根通高扁条）：
  // 每根正反两面各 1 quad = 4 tris，5 根共 20 tris。
  const picketZ = 0.016;
  const picketHalfW = 0.018;
  const picketY0 = 0.195;
  const picketY1 = 1.04;
  for (const px of [-0.65, -0.31, 0, 0.31, 0.65]) {
    b.addQuadFace(
      [px - picketHalfW, picketY0, picketZ],
      [px + picketHalfW, picketY0, picketZ],
      [px + picketHalfW, picketY1, picketZ],
      [px - picketHalfW, picketY1, picketZ],
      enamel,
    );
    b.addQuadFace(
      [px + picketHalfW, picketY0, -picketZ],
      [px - picketHalfW, picketY0, -picketZ],
      [px - picketHalfW, picketY1, -picketZ],
      [px + picketHalfW, picketY1, -picketZ],
      enamelShade,
    );
  }

  return {
    geometry: b.toGeometry(),
    material: getGuardrailMaterial(),
    triangles: b.triangles,
    moduleLength: GUARDRAIL_MODULE_LENGTH,
  };
}

/** 沿折线按 2.0 m 模数批量铺设白色京式护栏 */
export function createGuardrailRun(
  points: PolylinePoint[],
  options: RunOptions = {},
): FurnitureRun {
  const kit = options.kit ?? buildGuardrailKit();
  return createModuleRun(kit, points, options, 'guardrail');
}

// ---------------------------------------------------------------------------
// Wave 12：白色京式（倒 U 拱）镀锌钢中央 / 机非隔离护栏（独立 kit，2.0 m 模组）
// ---------------------------------------------------------------------------

export const JING_GUARDRAIL_MODULE_LENGTH = 2.0;

/** 京式护栏变体：'median' 中央隔离（高约 1.10 m）/ 'bike-lane' 机非隔离（高约 0.90 m） */
export type JingGuardrailVariant = 'median' | 'bike-lane';

/**
 * 构建单节 2.0 m 白色京式（倒 U 拱花纹）镀锌钢护栏（本地 X 方向延伸，立柱在 x=0）：
 *  - 米白烤漆 `#e6e8ea`（max 234 ≤ 238）立柱 + 上下横梁 + 4 组倒 U 型拱形钢栅 + 4 根竖向栅条；
 *  - 上横梁前后镶蓝 / 红交替反光警示片（`#1a5fae` / `#c23a2f`，可见双面）；
 *  - 深色配重底座 `#34383c` + 黄色反光条带 `#d8b23a`；
 *  - 与旧 `buildGuardrailKit`（60 tris 简化版）并存，供 propAssembler 在主干道中央 / 机非分隔带布设。
 */
export function buildJingGuardrailKit(variant: JingGuardrailVariant = 'median'): FurnitureKit {
  const b = new FurnitureBuilder();
  const enamel: RGB = rgb(0xe6e8ea);
  const enamelShade: RGB = rgb(0xc9ced2);
  const enamelCap: RGB = rgb(0xd8dce0);
  const baseDark: RGB = rgb(0x34383c);
  const stripeYellow: RGB = rgb(0xd8b23a);
  const reflBlue: RGB = rgb(0x1a5fae);
  const reflRed: RGB = rgb(0xc23a2f);

  const median = variant !== 'bike-lane';
  const topRailY = median ? 1.04 : 0.84;
  const topRailH = median ? 0.075 : 0.06;
  const bottomRailY = median ? 0.19 : 0.16;
  const bottomRailH = 0.05;
  const postTopY = median ? 1.14 : 0.93;
  const archBaseY = bottomRailY + bottomRailH / 2;
  const archTopY = topRailY - topRailH / 2;
  const archLegY = median ? 0.8 : 0.64;

  // 深色配重底座（顶面 + 四侧，省去贴地底面）+ 黄色反光条带
  b.addBoxFaces(0, 0.07, 0, 0.4, 0.14, 0.36, baseDark, {
    top: true,
    bottom: false,
    front: true,
    back: true,
    left: true,
    right: true,
  });
  b.addBoxFaces(0, 0.098, 0, 0.412, 0.042, 0.372, stripeYellow, {
    top: true,
    bottom: false,
    front: true,
    back: true,
    left: true,
    right: true,
  });

  // 立柱（四面）+ 柱帽 + 四棱锥顶帽
  b.addBoxFaces(0, (0.14 + postTopY) / 2, 0, 0.085, postTopY - 0.14, 0.085, enamel, {
    top: false,
    bottom: false,
    front: true,
    back: true,
    left: true,
    right: true,
  });
  b.addBoxFaces(0, postTopY + 0.03, 0, 0.105, 0.05, 0.105, enamelCap, {
    top: true,
    bottom: false,
    front: true,
    back: true,
    left: true,
    right: true,
  });
  b.addPyramidCap(0, postTopY + 0.055, 0, 0.07, 0.1, enamel);

  // 上下横梁（相邻模组首尾相接：仅顶面 + 前后侧面 = 6 tris / 道）
  const railFaces = { top: true, bottom: false, front: true, back: true, left: false, right: false };
  b.addBoxFaces(0, topRailY, 0, JING_GUARDRAIL_MODULE_LENGTH, topRailH, 0.06, enamel, railFaces);
  b.addBoxFaces(0, bottomRailY, 0, JING_GUARDRAIL_MODULE_LENGTH, bottomRailH, 0.05, enamel, railFaces);

  // 4 组倒 U 拱形竖栅（7 点方管 radial 4）+ 4 根竖向栅条（正反双面，避开中心立柱）
  for (const ax of [-0.78, -0.42, 0.42, 0.78]) {
    const hw = 0.15;
    const midY = archTopY - 0.11;
    b.addTube(
      [
        new THREE.Vector3(ax - hw, archBaseY, 0),
        new THREE.Vector3(ax - hw, archLegY, 0),
        new THREE.Vector3(ax - hw * 0.72, midY, 0),
        new THREE.Vector3(ax, archTopY, 0),
        new THREE.Vector3(ax + hw * 0.72, midY, 0),
        new THREE.Vector3(ax + hw, archLegY, 0),
        new THREE.Vector3(ax + hw, archBaseY, 0),
      ],
      [0.018, 0.018, 0.018, 0.018, 0.018, 0.018, 0.018],
      4,
      enamel,
    );
  }
  for (const px of [-0.6, -0.16, 0.16, 0.6]) {
    const halfW = 0.016;
    b.addQuadFace(
      [px - halfW, archBaseY, 0.015],
      [px + halfW, archBaseY, 0.015],
      [px + halfW, archTopY, 0.015],
      [px - halfW, archTopY, 0.015],
      enamel,
    );
    b.addQuadFace(
      [px + halfW, archBaseY, -0.015],
      [px - halfW, archBaseY, -0.015],
      [px - halfW, archTopY, -0.015],
      [px + halfW, archTopY, -0.015],
      enamelShade,
    );
  }

  // 上横梁蓝 / 红反光警示片（前后双面，交替颜色）
  const tabW = 0.2;
  const tabH = Math.min(0.085, topRailH * 0.86);
  const tabZ = 0.033;
  const tabXs = [-0.72, -0.3, 0.3, 0.72];
  for (let i = 0; i < tabXs.length; i++) {
    const cx = tabXs[i]!;
    const col = i % 2 === 0 ? reflBlue : reflRed;
    const x0 = cx - tabW / 2;
    const x1 = cx + tabW / 2;
    const y0 = topRailY - tabH / 2;
    const y1 = topRailY + tabH / 2;
    b.addQuadFace([x0, y0, tabZ], [x1, y0, tabZ], [x1, y1, tabZ], [x0, y1, tabZ], col);
    b.addQuadFace([x1, y0, -tabZ], [x0, y0, -tabZ], [x0, y1, -tabZ], [x1, y1, -tabZ], col);
  }

  return {
    geometry: b.toGeometry(),
    material: getGuardrailMaterial(),
    triangles: b.triangles,
    moduleLength: JING_GUARDRAIL_MODULE_LENGTH,
  };
}

/** 沿折线按 2.0 m 模数批量铺设白色京式护栏（默认参与投影） */
export function createJingGuardrailRun(
  points: PolylinePoint[],
  options: RunOptions & { variant?: JingGuardrailVariant } = {},
): FurnitureRun {
  const variant = options.variant ?? 'median';
  const kit = options.kit ?? buildJingGuardrailKit(variant);
  return createModuleRun(
    kit,
    points,
    { ...options, castShadow: options.castShadow ?? true },
    `jing-guardrail-${variant}`,
  );
}

/** 中央隔离白色京式护栏（观鱼大街 / 湖陵二路 / 建设路 / 孝贤大道 中央分隔带，默认投影） */
export function createMedianJingGuardrails(
  points: PolylinePoint[],
  options: RunOptions = {},
): FurnitureRun {
  return createJingGuardrailRun(points, { ...options, variant: 'median' });
}

/** 机非隔离白色京式护栏（机动车道 / 非机动车道分隔，默认投影） */
export function createBikeLaneJingGuardrails(
  points: PolylinePoint[],
  options: RunOptions = {},
): FurnitureRun {
  return createJingGuardrailRun(points, { ...options, variant: 'bike-lane' });
}

/** 白色京式护栏实例集（按点位直接铺设，默认 castShadow = true；1 draw call） */
export function createJingGuardrailInstances(
  placements: FurniturePlacement[],
  options: FurnitureInstancesOptions & { variant?: JingGuardrailVariant } = {},
): InstancedFurniture {
  const variant = options.variant ?? 'median';
  const kit = options.kit ?? buildJingGuardrailKit(variant);
  return createFurnitureInstances(kit, placements, {
    name: options.name ?? `jing-guardrail-${variant}`,
    castShadow: options.castShadow ?? true,
    receiveShadow: options.receiveShadow,
  });
}

// ===========================================================================
// 2. 路灯（主干道双挑臂玉兰/弯杆路灯 + 支路单臂路灯）
// ===========================================================================

const LAMP_POLE: RGB = rgb(0x9aa0a2);
const LAMP_BASE: RGB = rgb(0x757b7e);
// Wave 10：灯罩 / 透镜 / 腰线漫反射统一压到暖琥珀羊皮纸色（sRGB max channel ≤ 233，原 0xf7f1df = 247 奶白）
const LAMP_HEAD: RGB = rgb(0xe8cfa4);
const LAMP_LENS: RGB = rgb(0xe9cf9e);
const LAMP_GLOW_RIM: RGB = rgb(0xe3c48e);
const LAMP_ACCENT: RGB = rgb(0x4d5357);

/**
 * 地面光斑的「地面基准相对高度」（米）：
 *  - 车行道：沥青路面位于地面基准 y = 0（路口为 0.015），光池抬到 0.035 稳定压在路面之上；
 *  - 人行道：砖面位于 y = 0.15（CURB_HEIGHT_M），光池抬到 0.168 避免被人行道 / 地块面深度遮挡。
 * 旧实现把光斑放在本地 y = 0.02，叠到实例高度后仍低于人行道 0.15 与地块地面 0.14 → 整片被深度剔除。
 */
const LAMP_ROAD_POOL_SURFACE_Y = 0.035;
const LAMP_SIDEWALK_POOL_SURFACE_Y = 0.168;
/** 体积光锥底面高度（地面基准相对值，略高于车行道面，底面 alpha 为 0 无硬边） */
const LAMP_CONE_BASE_SURFACE_Y = 0.05;

/** 路灯黄昏光斑 / 光锥几何描述（每盏灯头一组） */
interface LampDuskGlowHead {
  /** 灯头本地 X（米）。灯臂方向：单臂灯本地 +X 恒指向车行道；双挑臂 ±X 各一臂 */
  x: number;
  /** 灯头发光核心本地高度（光锥顶点，米） */
  y: number;
  /** 光锥底面半径（米） */
  coneRadius: number;
}

interface LampDuskGlowSpec {
  /**
   * 路灯实例原点相对所在地面基准的高度（米）：双挑臂 0.05、单臂 0.15。
   * 光斑 / 光锥的本地 y 由「地面基准相对高度 − baseY」反算，
   * 保证无论实例落在人行道（+0.15）还是双挑臂基准（+0.05），光池都精确贴合
   * 沥青路面（0.035）与人行道砖面（0.168），既不悬空也不被地面深度遮挡。
   */
  baseY: number;
  heads: LampDuskGlowHead[];
  /** 车行道主光斑半宽（米） */
  roadPoolHalf: number;
  /** 主光斑沿灯臂方向额外外移距离（米）：把光池推到沥青车行道上、位于灯头偏车行道一侧 */
  roadPoolShift: number;
  /** 人行道小光斑半宽（米） */
  sidewalkPoolHalf: number;
  /** 人行道小光斑中心本地 X（朝人行道一侧偏移，单臂灯为负值） */
  sidewalkPoolX: number;
}

/**
 * 构建路灯黄昏光晕附加几何（本地坐标，随路灯实例矩阵一起旋转/缩放）：
 *  - 车行道主光斑（aKind = 0，UV 径向衰减）：每个灯头沿自身灯臂方向 (sign(x)) 外移 roadPoolShift，
 *    落在车行道上的可见；双挑臂朝地块一侧的光斑位于人行道 / 地块面之下，自然被遮挡；
 *  - 每个灯头 1 个 10 边截锥光柱（aKind = 1，aFade 底面 0 → 顶点 1）；
 *  - 人行道小光斑（aKind = 2）：围绕灯杆底座，铺在人行道砖面上。
 * 合并为 1 个 geometry，全部路灯实例共用 1 个加法混合材质 = 每类路灯仅 +1 Draw Call。
 */
function buildLampDuskGlowGeometry(spec: LampDuskGlowSpec): THREE.BufferGeometry {
  const pos: number[] = [];
  const nor: number[] = [];
  const uv: number[] = [];
  const kind: number[] = [];
  const fade: number[] = [];
  const idx: number[] = [];

  const { baseY, heads } = spec;
  const roadPoolY = LAMP_ROAD_POOL_SURFACE_Y - baseY;
  const sidewalkPoolY = LAMP_SIDEWALK_POOL_SURFACE_Y - baseY;

  /** 贴地 / 贴砖面光斑 quad（法线朝上，逆时针绕序，UV 0..1 供径向衰减） */
  const addPool = (cx: number, cz: number, half: number, y: number, poolKind: number): void => {
    const base = pos.length / 3;
    pos.push(
      cx - half, y, cz + half,
      cx + half, y, cz + half,
      cx + half, y, cz - half,
      cx - half, y, cz - half,
    );
    for (let k = 0; k < 4; k++) {
      nor.push(0, 1, 0);
      kind.push(poolKind);
      fade.push(0);
    }
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  };

  // 车行道主光斑：沿灯臂方向（单臂 +X 恒朝车行道）外移，中心位于灯头偏车行道一侧
  for (const h of heads) {
    const armDir = h.x >= 0 ? 1 : -1;
    addPool(h.x + armDir * spec.roadPoolShift, 0, spec.roadPoolHalf, roadPoolY, 0);
  }
  // 人行道小光斑：围绕灯杆底座，铺在人行道砖面上
  addPool(spec.sidewalkPoolX, 0, spec.sidewalkPoolHalf, sidewalkPoolY, 2);

  // 柔和体积光锥（底面略高于车行道面、顶点贴近灯头）
  const radial = 10;
  const rTop = 0.26;
  const coneBaseY = LAMP_CONE_BASE_SURFACE_Y - baseY;
  for (const h of heads) {
    const apexY = Math.max(coneBaseY + 0.5, h.y);
    const height = apexY - coneBaseY;
    const rBot = h.coneRadius;
    const slope = (rBot - rTop) / height;
    const ringBase = pos.length / 3;
    for (let ring = 0; ring < 2; ring++) {
      const radius = ring === 0 ? rBot : rTop;
      const y = ring === 0 ? coneBaseY : apexY;
      for (let j = 0; j < radial; j++) {
        const theta = (j / radial) * Math.PI * 2;
        const cx = Math.cos(theta);
        const sz = Math.sin(theta);
        pos.push(h.x + cx * radius, y, sz * radius);
        const nl = Math.hypot(cx, slope, sz) || 1;
        nor.push(cx / nl, slope / nl, sz / nl);
        uv.push(j / radial, ring);
        kind.push(1);
        fade.push(ring);
      }
    }
    for (let j = 0; j < radial; j++) {
      const j1 = (j + 1) % radial;
      const a = ringBase + j; // 底面 ring
      const b = ringBase + radial + j; // 顶点 ring
      const c = ringBase + radial + j1;
      const d = ringBase + j1;
      idx.push(a, b, c, a, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geom.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geom.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));
  geom.setAttribute('aFade', new THREE.Float32BufferAttribute(fade, 1));
  geom.setIndex(idx);
  geom.computeBoundingSphere();
  return geom;
}

/** 主干道双挑臂弯杆路灯（总高约 9.5 m，本地 ±X 双向出臂；灯罩带暖色 LED 发光） */
export function buildDoubleArmLampKit(): FurnitureKit {
  const b = new FurnitureBuilder();

  // 底座 + 法兰盘 + 铸铁装饰基座（Wave 11：八角束腰环 + 地脚螺栓 + 竖向筋板）
  b.addBox(0, 0.25, 0, 0.38, 0.5, 0.38, LAMP_BASE);
  b.addBox(0, 0.04, 0, 0.52, 0.08, 0.52, LAMP_BASE);
  b.addBox(0, 0.36, 0, 0.44, 0.09, 0.44, LAMP_ACCENT, 0, Math.PI / 4, 0);
  b.addBox(0, 0.545, 0, 0.34, 0.08, 0.34, LAMP_BASE);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.addBox(sx * 0.21, 0.1, sz * 0.21, 0.055, 0.08, 0.055, LAMP_ACCENT);
    }
  }
  b.addBox(0.2, 0.2, 0, 0.04, 0.2, 0.1, LAMP_ACCENT);
  b.addBox(-0.2, 0.2, 0, 0.04, 0.2, 0.1, LAMP_ACCENT);
  b.addBox(0, 0.2, 0.2, 0.1, 0.2, 0.04, LAMP_ACCENT);
  b.addBox(0, 0.2, -0.2, 0.1, 0.2, 0.04, LAMP_ACCENT);
  // 灯杆（轻微收分）
  b.addTube(
    [new THREE.Vector3(0, 0.3, 0), new THREE.Vector3(0, 4.6, 0), new THREE.Vector3(0, 9.2, 0)],
    [0.13, 0.095, 0.07],
    6,
    LAMP_POLE,
  );
  // 检修箱
  b.addBox(0, 2.6, 0.14, 0.22, 0.34, 0.16, LAMP_ACCENT);
  // 顶部装饰宝顶
  coneAt(b, 0, 9.44, 0, 0.09, 0.42, 5, LAMP_POLE, true);

  // 双向弯杆挑臂 + 玉兰灯头
  for (const side of [-1, 1] as const) {
    // 灯臂根部装饰法兰箍（Wave 11 支架细部）
    b.addBox(side * 0.17, 8.17, 0, 0.12, 0.2, 0.2, LAMP_ACCENT);
    b.addTube(
      [
        new THREE.Vector3(side * 0.08, 8.15, 0),
        new THREE.Vector3(side * 0.55, 8.8, 0),
        new THREE.Vector3(side * 1.45, 8.95, 0),
        new THREE.Vector3(side * 2.1, 8.68, 0),
      ],
      [0.06, 0.052, 0.045, 0.038],
      4,
      LAMP_POLE,
    );
    // 灯头：压扁二十面体（玉兰灯罩，黄昏整体发暖光）
    const head = new THREE.IcosahedronGeometry(1, 0);
    _tmpEuler.set(0, 0.4, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(side * 2.12, 8.6, 0);
    _tmpScale.set(0.42, 0.15, 0.24);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    b.add(head, _tmpMat, LAMP_HEAD, LAMP_BODY_GLOW_UV);
    // 灯罩下沿 LED 透镜盖（使用 GLOW_UV，随路灯材质在黄昏高亮 HDR 自发光）
    _tmpPos.set(side * 2.12, 8.505, 0);
    _tmpScale.set(0.34, 0.052, 0.18);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    b.add(head, _tmpMat, LAMP_LENS, GLOW_UV);
    head.dispose();
    // 灯罩中部发光腰线
    b.addBox(side * 2.12, 8.625, 0, 0.7, 0.035, 0.4, LAMP_GLOW_RIM, 0, 0.4, 0, GLOW_UV);
    // 灯头深色灯框环（围绕暖色透镜的 housing bezel）
    addBezelRing(b, side * 2.12, 8.535, 0, 0.44, 0.27, 0.34, 0.18, 0.045, LAMP_ACCENT);
    // 灯头深色上盖（加宽，形成清晰的深色 housing cap）
    b.addBox(side * 2.12, 8.76, 0, 0.74, 0.05, 0.38, LAMP_ACCENT);
  }

  return {
    geometry: b.toGeometry(),
    material: getStreetLampMaterial(),
    triangles: b.triangles,
    duskGlow: {
      geometry: buildLampDuskGlowGeometry({
        // 双挑臂灯实例落点 y = 地面基准 + 0.05（见 propAssembler）
        baseY: 0.05,
        // 光锥半径收紧 4.6 → 3.2 m：只环绕灯头正下方的灯柱，不再横跨天空
        heads: [
          { x: -2.12, y: 8.46, coneRadius: 3.2 },
          { x: 2.12, y: 8.46, coneRadius: 3.2 },
        ],
        // 每个灯头沿灯臂方向外移 2.2 m → 光斑中心距灯杆 4.32 m，铺满灯下沥青车行道
        roadPoolHalf: 5.2,
        roadPoolShift: 2.2,
        // 灯杆底座周围的人行道小光斑（人行道宽 3–5 m）
        sidewalkPoolHalf: 1.65,
        sidewalkPoolX: 0,
      }),
      material: getStreetLampDuskMaterial(),
    },
  };
}

/** 支路单臂路灯（总高约 7 m，本地 +X 单侧出臂；灯罩带暖色 LED 发光） */
export function buildSingleArmLampKit(): FurnitureKit {
  const b = new FurnitureBuilder();

  b.addBox(0, 0.22, 0, 0.32, 0.44, 0.32, LAMP_BASE);
  b.addBox(0, 0.035, 0, 0.44, 0.07, 0.44, LAMP_BASE);
  // Wave 11：铸铁装饰基座（八角束腰环 + 地脚螺栓 + 竖向筋板）
  b.addBox(0, 0.31, 0, 0.38, 0.08, 0.38, LAMP_ACCENT, 0, Math.PI / 4, 0);
  b.addBox(0, 0.465, 0, 0.29, 0.07, 0.29, LAMP_BASE);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.addBox(sx * 0.175, 0.085, sz * 0.175, 0.05, 0.07, 0.05, LAMP_ACCENT);
    }
  }
  b.addBox(0.18, 0.17, 0, 0.035, 0.14, 0.09, LAMP_ACCENT);
  b.addBox(-0.18, 0.17, 0, 0.035, 0.14, 0.09, LAMP_ACCENT);
  b.addBox(0, 0.17, 0.18, 0.09, 0.14, 0.035, LAMP_ACCENT);
  b.addBox(0, 0.17, -0.18, 0.09, 0.14, 0.035, LAMP_ACCENT);
  b.addTube(
    [new THREE.Vector3(0, 0.26, 0), new THREE.Vector3(0, 3.5, 0), new THREE.Vector3(0, 6.9, 0)],
    [0.11, 0.085, 0.06],
    5,
    LAMP_POLE,
  );
  b.addBox(0, 2.0, 0.12, 0.18, 0.28, 0.14, LAMP_ACCENT);
  coneAt(b, 0, 7.08, 0, 0.075, 0.36, 5, LAMP_POLE, true);

  // 灯臂根部装饰法兰箍（Wave 11 支架细部）
  b.addBox(0.14, 6.02, 0, 0.1, 0.16, 0.16, LAMP_ACCENT);
  b.addTube(
    [
      new THREE.Vector3(0.06, 6.0, 0),
      new THREE.Vector3(0.45, 6.55, 0),
      new THREE.Vector3(1.15, 6.68, 0),
      new THREE.Vector3(1.65, 6.45, 0),
    ],
    [0.05, 0.044, 0.038, 0.032],
    4,
    LAMP_POLE,
  );

  const head = new THREE.IcosahedronGeometry(1, 0);
  _tmpEuler.set(0, 0.3, 0);
  _tmpQuat.setFromEuler(_tmpEuler);
  _tmpPos.set(1.68, 6.38, 0);
  _tmpScale.set(0.38, 0.14, 0.22);
  _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
  b.add(head, _tmpMat, LAMP_HEAD, LAMP_BODY_GLOW_UV);
  // 灯罩下沿 LED 透镜盖
  _tmpPos.set(1.68, 6.29, 0);
  _tmpScale.set(0.3, 0.05, 0.165);
  _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
  b.add(head, _tmpMat, LAMP_LENS, GLOW_UV);
  head.dispose();
  // 灯罩发光腰线
  b.addBox(1.68, 6.405, 0, 0.62, 0.032, 0.36, LAMP_GLOW_RIM, 0, 0.3, 0, GLOW_UV);
  // 灯头深色灯框环 + 加宽深色上盖
  addBezelRing(b, 1.68, 6.32, 0, 0.4, 0.245, 0.31, 0.175, 0.04, LAMP_ACCENT);
  b.addBox(1.68, 6.525, 0, 0.62, 0.045, 0.34, LAMP_ACCENT);

  return {
    geometry: b.toGeometry(),
    material: getStreetLampMaterial(),
    triangles: b.triangles,
    duskGlow: {
      geometry: buildLampDuskGlowGeometry({
        // 单臂灯实例落点 y = 地面基准 + 0.15（人行道砖面高度）
        baseY: 0.15,
        // 光锥半径收紧 3.9 → 2.8 m：只环绕灯头正下方的灯柱
        heads: [{ x: 1.68, y: 6.25, coneRadius: 2.8 }],
        // 单臂灯本地 +X 恒指向最近道路中心线 → 光斑顺 +X 外移 2.0 m 铺到沥青车行道上
        roadPoolHalf: 4.8,
        roadPoolShift: 2.0,
        // 人行道在灯杆 −X 一侧，小光斑朝人行道方向略偏
        sidewalkPoolHalf: 1.65,
        sidewalkPoolX: -0.25,
      }),
      material: getStreetLampDuskMaterial(),
    },
  };
}

// ===========================================================================
// 3. 路口悬臂式红绿灯系统（三色自发光灯盘 + 红/绿倒计时灯箱）
// ===========================================================================

export type SignalState = 'red' | 'yellow' | 'green';

export interface TrafficLightHeadPlacement {
  x: number;
  z: number;
  /** 绕 Y 轴旋转（弧度）。默认 0：悬臂沿本地 +X 伸出，灯盘朝向本地 +Z */
  rotation?: number;
  /** 相位组编号（同组统一切换），默认 0 */
  group?: number;
}

export interface TrafficLightOptions {
  /** 是否在 update(dt) 中自动倒计时递减，默认 true */
  autoCountdown?: boolean;
  castShadow?: boolean;
}

export interface TrafficLightSystem {
  group: THREE.Group;
  /** 全部相位组编号（升序） */
  readonly groups: number[];
  /** 统一切换某相位组红绿灯（可同时设置倒计时秒数，0–99；0 显示 "00"） */
  setPhase(group: number, state: SignalState, countdown?: number): void;
  /** 仅更新某相位组的倒计时数字 */
  setCountdown(group: number, seconds: number): void;
  /** 查询相位组当前状态 */
  getPhase(group: number): { state: SignalState; countdown: number };
  /** 每帧调用：倒计时自动递减（autoCountdown = true 时生效） */
  update(dt: number): void;
  dispose(): void;
  stats: {
    heads: number;
    groups: number;
    trianglesPerHead: number;
    lensTriangles: number;
    drawCalls: number;
  };
}

// 灯盘本地位置（悬臂下方，灯面朝 +Z）
const SIGNAL_HOUSING_X = 4.62;
const SIGNAL_LENS_Y: [number, number, number] = [5.48, 5.02, 4.56]; // red / yellow / green
const SIGNAL_LENS_Z = 0.12;
const SIGNAL_LENS_RADIUS = 0.172;
const SIGNAL_COUNTDOWN_Y = 3.86;
const SIGNAL_COUNTDOWN_W = 0.8;
const SIGNAL_COUNTDOWN_H = 0.4;
const SIGNAL_COUNTDOWN_LOCAL = new THREE.Vector3(SIGNAL_HOUSING_X, SIGNAL_COUNTDOWN_Y, 0.108);

const SIGNAL_ON: [number, number, number] = [0xff3b2c, 0xffd43a, 0x39ff85];
const SIGNAL_OFF: [number, number, number] = [0x2a0b08, 0x2a2208, 0x0a2212];
/**
 * 信号灯 LED 灯盘自发光强度（emissiveIntensity，线性 HDR 倍率，由 setStreetLampGlow 的斜坡驱动）：
 *  - 午后基准 1.6（≥ 1.5）：亮灯 LED 在日光下仍保持饱和可读的 HDR 辐射；红/黄/绿线性亮度
 *    ≈ 0.39 / 1.10 / 1.19，均低于午后 bloom 阈值 2.35 → 清晰锐利、不过曝不泛光；
 *  - 黄金时刻（ramp = 0.38）：1.6 + 3.0 × 0.38^1.6 ≈ 2.24×，绿/黄亮度 ≈ 1.54 / 1.66 仍低于
 *    1.85 阈值 → 过渡平滑且保持锐利；
 *  - 黄昏满亮 4.6（≥ 3.5）：红 ≈ 1.13、黄 ≈ 3.16、绿 ≈ 3.41，稳定越过黄昏 bloom 阈值 0.90。
 */
const SIGNAL_LENS_DAY_INTENSITY = 1.6;
const SIGNAL_LENS_DUSK_INTENSITY = 4.6;
const SIGNAL_LENS_RAMP_CURVE = 1.6;
/** 熄灭灯盘颜色按最大强度归一：ramp 放大后熄灭灯盘仍保持暗色，不随亮灯一起泛亮 */
const SIGNAL_LENS_OFF_NORM = 1 / SIGNAL_LENS_DUSK_INTENSITY;

/** 信号灯盘当前时段发光强度（午后 1.6 → 黄金 ~2.24 → 黄昏 4.6，单调平滑） */
function signalLensIntensity(ramp: number): number {
  const r = clamp(ramp, 0, 1);
  return (
    SIGNAL_LENS_DAY_INTENSITY +
    (SIGNAL_LENS_DUSK_INTENSITY - SIGNAL_LENS_DAY_INTENSITY) * Math.pow(r, SIGNAL_LENS_RAMP_CURVE)
  );
}
/** 倒计时数字灯箱同款黄昏增益（配合 shader 内 1.18 基础倍率 → 满亮约 4.0×） */
const SIGNAL_COUNTDOWN_DUSK_BOOST = 2.4;

/** 七段 LED 数字笔画集合（0–9），每段为 [x, y, w, h] 归一化矩形。 */
const SEVEN_SEG: Record<number, number[]> = {
  0: [0, 1, 2, 3, 4, 5],
  1: [1, 2],
  2: [0, 1, 3, 4, 6],
  3: [0, 1, 2, 3, 6],
  4: [1, 2, 5, 6],
  5: [0, 2, 3, 5, 6],
  6: [0, 2, 3, 4, 5, 6],
  7: [0, 1, 2],
  8: [0, 1, 2, 3, 4, 5, 6],
  9: [0, 1, 2, 3, 5, 6],
};

type SegRect = [number, number, number, number];

/** 在 (x, y, w, h) 内绘制单个七段数字；ghost 为未点亮笔画的暗淡底纹。 */
function drawSevenSegDigit(
  ctx: CanvasRenderingContext2D,
  digit: number,
  x: number,
  y: number,
  w: number,
  h: number,
  t: number,
  color: string,
  highlight: string,
  ghost?: string,
): void {
  const gap = 1.2;
  const half = h / 2;
  const rects: SegRect[] = [
    [x + t + gap, y, w - 2 * (t + gap), t], // A 上横
    [x + w - t, y + t + gap, t, half - t - gap * 1.5], // B 右上竖
    [x + w - t, y + half + gap * 0.5, t, half - t - gap * 1.5], // C 右下竖
    [x + t + gap, y + h - t, w - 2 * (t + gap), t], // D 下横
    [x, y + half + gap * 0.5, t, half - t - gap * 1.5], // E 左下竖
    [x, y + t + gap, t, half - t - gap * 1.5], // F 左上竖
    [x + t + gap, y + half - t / 2, w - 2 * (t + gap), t], // G 中横
  ];
  const drawRects = (indices: number[], fill: string, inset: number): void => {
    ctx.fillStyle = fill;
    for (const idx of indices) {
      const r = rects[idx];
      ctx.fillRect(r[0] + inset, r[1] + inset, Math.max(1, r[2] - inset * 2), Math.max(1, r[3] - inset * 2));
    }
  };
  if (ghost) {
    drawRects([0, 1, 2, 3, 4, 5, 6], ghost, 0);
  }
  const active = SEVEN_SEG[digit] ?? [];
  drawRects(active, color, 0);
  drawRects(active, highlight, 1.8);
}

function createCountdownAtlas(): THREE.Texture {
  if (typeof document === 'undefined') {
    const data = new Uint8Array([0, 0, 0, 255]);
    const tex = new THREE.DataTexture(data, 1, 1);
    tex.needsUpdate = true;
    return tex;
  }
  const canvas = document.createElement('canvas');
  // 10 列 × 20 行（红 0–99 / 绿 0–99），每格 128×64（2:1，与倒计时灯箱平面比例一致）
  canvas.width = 1280;
  canvas.height = 1280;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const data = new Uint8Array([0, 0, 0, 255]);
    const tex = new THREE.DataTexture(data, 1, 1);
    tex.needsUpdate = true;
    return tex;
  }
  const cols = 10;
  const rows = 20;
  const tileW = canvas.width / cols; // 128
  const tileH = canvas.height / rows; // 64
  ctx.fillStyle = '#050607';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const digitW = 30;
  const digitH = 46;
  const stroke = 6;
  const digitGap = 8;
  const startX = (tileW - (digitW * 2 + digitGap)) / 2;

  for (let colorRow = 0; colorRow < 2; colorRow++) {
    const color = colorRow === 0 ? '#ff3b2c' : '#39ff85';
    const highlight = colorRow === 0 ? '#ffb3a8' : '#c4ffdc';
    for (let n = 0; n < 100; n++) {
      const col = n % 10;
      const rowWithin = Math.floor(n / 10);
      const row = colorRow * 10 + rowWithin;
      const tx = col * tileW;
      const ty = row * tileH;
      // 灯箱底板 + 内嵌细边框
      ctx.fillStyle = '#07090a';
      ctx.fillRect(tx, ty, tileW, tileH);
      ctx.fillStyle = '#0c0f11';
      ctx.fillRect(tx + 3, ty + 3, tileW - 6, tileH - 6);
      ctx.strokeStyle = '#1d2226';
      ctx.lineWidth = 2;
      ctx.strokeRect(tx + 4, ty + 4, tileW - 8, tileH - 8);

      const tens = Math.floor(n / 10);
      const ones = n % 10;
      ctx.save();
      ctx.shadowColor = color;
      ctx.shadowBlur = 7;
      drawSevenSegDigit(
        ctx,
        tens,
        tx + startX,
        ty + 9,
        digitW,
        digitH,
        stroke,
        color,
        highlight,
        'rgba(240,242,244,0.055)',
      );
      drawSevenSegDigit(
        ctx,
        ones,
        tx + startX + digitW + digitGap,
        ty + 9,
        digitW,
        digitH,
        stroke,
        color,
        highlight,
        'rgba(240,242,244,0.055)',
      );
      ctx.restore();
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function buildSignalStructureGeometry(): THREE.BufferGeometry {
  const b = new FurnitureBuilder();
  const pole: RGB = rgb(0x8e9496);
  const base: RGB = rgb(0x6d7275);
  // 灯箱 / 遮阳罩：保持深石墨色（与高亮灯盘形成强对比），同时略抬明度让卷边与罩体
  // 在日光下能接住高光、读出立体轮廓，避免整颗灯头沦为死黑剪影
  const housing: RGB = rgb(0x272c30);
  const housingEdge: RGB = rgb(0x474e54);
  const visor: RGB = rgb(0x1a1f23);
  const visorEdge: RGB = rgb(0x323940);
  // 背面检修件（背向路口的灯头背面不再是无细节的死黑平板）：浅灰检修门 / 深色百叶 / 中灰线管
  // 明度较 Wave 5 再抬一档（0x434b51→0x5b646b 等），使 20–30 px 的远景背面也能读出层次而非黑块
  const backPanel: RGB = rgb(0x5b646b);
  const backRib: RGB = rgb(0x363d43);
  const backConduit: RGB = rgb(0x737c82);
  const backLabel: RGB = rgb(0xc6c2b2);
  // Wave 10：信号灯矩形遮光背板（深石墨背板 + 浅灰压边 + 螺栓）与悬臂抱箍 / 支架五金
  const backplate: RGB = rgb(0x252a2e);
  const backplateRim: RGB = rgb(0x4f575e);
  const backplateBolt: RGB = rgb(0x8c949a);
  const armCollar: RGB = rgb(0x7b8388);
  const armBracket: RGB = rgb(0x3a4147);
  // Wave 12：电子警察抓拍设备配色（白壳 ≤ 234 / 深色镜头 / 浅灰 LED 频闪灯阵）
  const camWhite: RGB = rgb(0xe6e8ea);
  const camLens: RGB = rgb(0x15191d);
  const camStrobe: RGB = rgb(0xd8dde0);

  // 基础（法兰地脚螺栓 + 杆脚加强筋）+ 八角立柱 + 悬臂 + 斜撑
  b.addBox(0, 0.03, 0, 0.58, 0.06, 0.58, base);
  b.addBox(0, 0.14, 0, 0.46, 0.26, 0.46, base);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.addBox(sx * 0.185, 0.285, sz * 0.185, 0.055, 0.05, 0.055, armCollar);
      b.addBox(sx * 0.16, 0.36, sz * 0.16, 0.045, 0.14, 0.045, armBracket);
    }
  }
  // 八角杆（radial 8）
  b.addTube(
    [new THREE.Vector3(0, 0.2, 0), new THREE.Vector3(0, 3.0, 0), new THREE.Vector3(0, 6.15, 0)],
    [0.15, 0.125, 0.1],
    8,
    pole,
  );
  b.addTube(
    [new THREE.Vector3(0.08, 5.84, 0), new THREE.Vector3(5.3, 5.8, 0)],
    [0.085, 0.065],
    6,
    pole,
  );
  b.addTube(
    [new THREE.Vector3(0.05, 4.85, 0), new THREE.Vector3(2.3, 5.78, 0)],
    [0.05, 0.045],
    4,
    pole,
  );

  // 纵向三灯灯箱背板（加深箱体，为遮阳罩留出纵深）
  b.addBox(SIGNAL_HOUSING_X, 5.02, 0.0, 0.6, 1.5, 0.16, housing);
  // 灯箱卷边边框（浅灰）
  b.addBox(SIGNAL_HOUSING_X, 5.02, -0.085, 0.66, 1.56, 0.02, housingEdge);

  // --- Wave 10：矩形信号灯背板（四向各宽出灯箱 ~0.17 m）---
  // 主背板 + 前后浅灰压边外框 + 四角固定螺栓：前视勾出清晰市政信号灯轮廓，
  // 背面检修门四周亦露出压边背板层次，解决 Shot 08 “信号灯背面无细节死黑平板”。
  const bpCx = SIGNAL_HOUSING_X;
  const bpCy = 5.02;
  const bpW = 0.94;
  const bpH = 1.78;
  const bpX0 = bpCx - bpW / 2;
  const bpX1 = bpCx + bpW / 2;
  const bpY0 = bpCy - bpH / 2;
  const bpY1 = bpCy + bpH / 2;
  b.addBox(bpCx, bpCy, 0.015, bpW, bpH, 0.03, backplate);
  const bpRimT = 0.036;
  // 前压边（略凸出背板正面）
  b.addBox(bpCx, bpY1, 0.036, bpW, bpRimT, 0.016, backplateRim);
  b.addBox(bpCx, bpY0, 0.036, bpW, bpRimT, 0.016, backplateRim);
  b.addBox(bpX0, bpCy, 0.036, bpRimT, bpH, 0.016, backplateRim);
  b.addBox(bpX1, bpCy, 0.036, bpRimT, bpH, 0.016, backplateRim);
  // 后压边（背面视角勾出背板轮廓）
  b.addBox(bpCx, bpY1, -0.016, bpW, bpRimT, 0.016, backplateRim);
  b.addBox(bpCx, bpY0, -0.016, bpW, bpRimT, 0.016, backplateRim);
  b.addBox(bpX0, bpCy, -0.016, bpRimT, bpH, 0.016, backplateRim);
  b.addBox(bpX1, bpCy, -0.016, bpRimT, bpH, 0.016, backplateRim);
  // 四角固定螺栓帽
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      b.addBox(bpCx + sx * 0.41, bpCy + sy * 0.83, 0.036, 0.04, 0.04, 0.024, backplateBolt);
    }
  }

  // 吊架
  b.addBox(SIGNAL_HOUSING_X, 5.87, 0, 0.08, 0.28, 0.08, housing);
  // 每个灯盘上方的半圆筒形深色遮阳罩（6 段弧面，向前伸出 0.24 m）
  const hoodRadius = SIGNAL_LENS_RADIUS + 0.052;
  const hoodSegments = 6;
  const hoodA0 = -Math.PI * 0.14;
  const hoodA1 = Math.PI * 1.14;
  const hoodZBack = SIGNAL_LENS_Z - 0.04;
  const hoodZFront = SIGNAL_LENS_Z + 0.24;
  for (const ly of SIGNAL_LENS_Y) {
    for (let s = 0; s < hoodSegments; s++) {
      const t0 = hoodA0 + ((hoodA1 - hoodA0) * s) / hoodSegments;
      const t1 = hoodA0 + ((hoodA1 - hoodA0) * (s + 1)) / hoodSegments;
      const c0 = Math.cos(t0);
      const s0 = Math.sin(t0);
      const c1 = Math.cos(t1);
      const s1 = Math.sin(t1);
      const A: [number, number, number] = [SIGNAL_HOUSING_X + c0 * hoodRadius, ly + s0 * hoodRadius, hoodZBack];
      const B: [number, number, number] = [SIGNAL_HOUSING_X + c1 * hoodRadius, ly + s1 * hoodRadius, hoodZBack];
      const C: [number, number, number] = [SIGNAL_HOUSING_X + c1 * hoodRadius, ly + s1 * hoodRadius, hoodZFront];
      const D: [number, number, number] = [SIGNAL_HOUSING_X + c0 * hoodRadius, ly + s0 * hoodRadius, hoodZFront];
      b.addQuadFace(A, B, C, D, s % 2 === 0 ? visor : visorEdge);
      // 前沿外翻卷边（略浅灰，勾出遮阳罩轮廓）
      const lipR = hoodRadius + 0.02;
      const E: [number, number, number] = [SIGNAL_HOUSING_X + c0 * lipR, ly + s0 * lipR, hoodZFront + 0.022];
      const F: [number, number, number] = [SIGNAL_HOUSING_X + c1 * lipR, ly + s1 * lipR, hoodZFront + 0.022];
      b.addQuadFace(D, C, F, E, housingEdge);
    }
    // Wave 10：遮阳罩内部横向百叶（2 片，下长上短，形成 louvered hood 层次）
    for (let k = 0; k < 2; k++) {
      const louverY = ly + 0.058 + k * 0.072;
      const louverW = (SIGNAL_LENS_RADIUS + 0.036) * 2 * (1 - k * 0.17);
      const louverZ = SIGNAL_LENS_Z + 0.105 + k * 0.045;
      b.addBox(
        SIGNAL_HOUSING_X,
        louverY,
        louverZ,
        louverW,
        0.018,
        0.15,
        k === 0 ? visorEdge : visor,
      );
    }
    // 灯盘外圈浅灰压环（让灯盘与深色箱体分离更清晰）
    for (let s = 0; s < 12; s++) {
      const t0 = (s / 12) * Math.PI * 2;
      const t1 = ((s + 1) / 12) * Math.PI * 2;
      const rIn = SIGNAL_LENS_RADIUS + 0.004;
      const rOut = SIGNAL_LENS_RADIUS + 0.03;
      const p0: [number, number, number] = [SIGNAL_HOUSING_X + Math.cos(t0) * rIn, ly + Math.sin(t0) * rIn, SIGNAL_LENS_Z - 0.008];
      const p1: [number, number, number] = [SIGNAL_HOUSING_X + Math.cos(t1) * rIn, ly + Math.sin(t1) * rIn, SIGNAL_LENS_Z - 0.008];
      const p2: [number, number, number] = [SIGNAL_HOUSING_X + Math.cos(t1) * rOut, ly + Math.sin(t1) * rOut, SIGNAL_LENS_Z - 0.01];
      const p3: [number, number, number] = [SIGNAL_HOUSING_X + Math.cos(t0) * rOut, ly + Math.sin(t0) * rOut, SIGNAL_LENS_Z - 0.01];
      // 朝向 +Z 的环形面（逆时针绕序）
      b.addQuadFace(p0, p3, p2, p1, visorEdge);
    }
  }
  // 倒计时灯箱（加宽加大，便于 30–40 m 外读清）+ 顶部小遮阳檐 + 连接件
  b.addBox(
    SIGNAL_HOUSING_X,
    SIGNAL_COUNTDOWN_Y,
    0.01,
    SIGNAL_COUNTDOWN_W + 0.14,
    SIGNAL_COUNTDOWN_H + 0.14,
    0.15,
    housing,
  );
  b.addBox(SIGNAL_HOUSING_X, SIGNAL_COUNTDOWN_Y + 0.3, 0.12, SIGNAL_COUNTDOWN_W + 0.2, 0.045, 0.22, housing);
  b.addBox(SIGNAL_HOUSING_X, 4.2, 0, 0.08, 0.22, 0.08, housing);

  // 灯头背面检修门 + 水平 / 垂直压筋 + 垂直线管 + 上下抱箍耳板（背面视角有可读的层次与轮廓）
  b.addBox(SIGNAL_HOUSING_X, 5.02, -0.102, 0.5, 1.34, 0.022, backPanel);
  for (let i = 0; i < 5; i++) {
    b.addBox(SIGNAL_HOUSING_X, 4.54 + i * 0.235, -0.123, 0.34, 0.04, 0.024, backRib);
  }
  b.addBox(SIGNAL_HOUSING_X - 0.15, 5.02, -0.126, 0.034, 1.26, 0.026, backRib);
  b.addBox(SIGNAL_HOUSING_X + 0.15, 5.02, -0.126, 0.034, 1.26, 0.026, backRib);
  b.addBox(SIGNAL_HOUSING_X + 0.225, 5.05, -0.132, 0.055, 1.22, 0.04, backConduit);
  b.addBox(SIGNAL_HOUSING_X, 5.72, -0.112, 0.14, 0.045, 0.05, backConduit);
  b.addBox(SIGNAL_HOUSING_X, 4.34, -0.112, 0.14, 0.045, 0.05, backConduit);
  // 背面检查标签牌（浅米灰小牌，嵌在压筋之间；远距亦能打破“黑洞”剪影）
  b.addBox(SIGNAL_HOUSING_X - 0.09, 5.305, -0.118, 0.22, 0.12, 0.012, backLabel);
  // 壳体两侧加强立边 + 悬臂抱箍 + 背部安装托架板 / 螺栓
  b.addBox(SIGNAL_HOUSING_X - 0.305, 5.02, -0.01, 0.04, 1.5, 0.17, housingEdge);
  b.addBox(SIGNAL_HOUSING_X + 0.305, 5.02, -0.01, 0.04, 1.5, 0.17, housingEdge);
  b.addBox(SIGNAL_HOUSING_X, 5.83, 0.0, 0.26, 0.2, 0.18, housingEdge);
  b.addBox(SIGNAL_HOUSING_X, 5.83, -0.155, 0.5, 0.16, 0.08, backConduit);
  b.addBox(SIGNAL_HOUSING_X - 0.14, 5.83, -0.205, 0.055, 0.055, 0.025, housingEdge);
  b.addBox(SIGNAL_HOUSING_X + 0.14, 5.83, -0.205, 0.055, 0.055, 0.025, housingEdge);
  // 倒计时灯箱背面检修盖 + 两条加强筋
  b.addBox(SIGNAL_HOUSING_X, SIGNAL_COUNTDOWN_Y, -0.074, 0.84, 0.46, 0.018, backPanel);
  b.addBox(SIGNAL_HOUSING_X, SIGNAL_COUNTDOWN_Y + 0.1, -0.092, 0.6, 0.03, 0.016, backRib);
  b.addBox(SIGNAL_HOUSING_X, SIGNAL_COUNTDOWN_Y - 0.1, -0.092, 0.6, 0.03, 0.016, backRib);

  // --- Wave 10：悬臂 / 立柱 / 灯箱抱箍与承重支架（真实市政五金连接件）---
  // 横臂↔立柱顶部抱箍（环绕立柱 + 前后 U 型卡箍耳板 / 侧向螺栓板）
  b.addBox(0, 5.84, 0, 0.32, 0.18, 0.32, armBracket);
  b.addBox(0, 5.84, 0.17, 0.26, 0.12, 0.036, armCollar);
  b.addBox(0, 5.84, -0.17, 0.26, 0.12, 0.036, armCollar);
  b.addBox(0.17, 5.84, 0, 0.04, 0.14, 0.2, armCollar);
  b.addBox(0, 5.84, 0.192, 0.055, 0.055, 0.016, backplateBolt);
  b.addBox(0, 5.84, -0.192, 0.055, 0.055, 0.016, backplateBolt);
  // 斜撑↔立柱下端抱箍 + 斜撑↔横臂上端抱箍
  b.addBox(0.02, 4.87, 0, 0.28, 0.14, 0.28, armBracket);
  b.addBox(0.02, 4.87, 0.15, 0.2, 0.1, 0.032, armCollar);
  b.addBox(2.3, 5.78, 0, 0.18, 0.17, 0.18, armBracket);
  b.addBox(2.42, 5.78, 0, 0.05, 0.12, 0.14, armCollar);
  // 横臂↔灯箱双抱箍（夹住横臂并托住灯箱顶板，位于现有吊架两侧）
  for (const bx of [SIGNAL_HOUSING_X - 0.27, SIGNAL_HOUSING_X + 0.27]) {
    b.addBox(bx, 5.8, 0, 0.1, 0.2, 0.19, armBracket);
    b.addBox(bx, 5.8, 0.105, 0.06, 0.06, 0.03, backplateBolt);
    b.addBox(bx, 5.8, -0.105, 0.06, 0.06, 0.03, backplateBolt);
  }
  // 倒计时灯箱挂架抱箍 + 前固定板
  b.addBox(SIGNAL_HOUSING_X, 4.17, 0, 0.18, 0.09, 0.16, armBracket);
  b.addBox(SIGNAL_HOUSING_X, 4.17, 0.1, 0.12, 0.07, 0.03, armCollar);

  // --- Wave 11：行人过街按钮 / 路口控制箱（立柱下部 ~1.18 m）---
  const pushY = 1.18;
  b.addBox(0, pushY, 0.21, 0.26, 0.38, 0.16, housing); // 控制箱体
  b.addBox(0, pushY, 0.295, 0.2, 0.3, 0.022, housingEdge); // 前面板
  b.addBox(0, pushY + 0.055, 0.312, 0.12, 0.12, 0.03, backLabel); // 行人按钮圆帽（米灰）
  b.addBox(0, pushY - 0.085, 0.308, 0.14, 0.05, 0.012, backPanel); // 按钮说明条
  b.addBox(0, pushY + 0.22, 0, 0.22, 0.055, 0.22, housingEdge); // 上抱箍
  b.addBox(0, pushY - 0.22, 0, 0.22, 0.055, 0.22, housingEdge); // 下抱箍
  // 倒计时灯箱遮阳侧颊 + 下滴水檐（加强倒计时箱体立体感）
  b.addBox(SIGNAL_HOUSING_X - 0.49, SIGNAL_COUNTDOWN_Y + 0.24, 0.13, 0.045, 0.2, 0.2, housing);
  b.addBox(SIGNAL_HOUSING_X + 0.49, SIGNAL_COUNTDOWN_Y + 0.24, 0.13, 0.045, 0.2, 0.2, housing);
  b.addBox(SIGNAL_HOUSING_X, SIGNAL_COUNTDOWN_Y - 0.285, 0.1, 0.98, 0.04, 0.16, housingEdge);

  // --- Wave 12：电子警察抓拍横杆（白壳摄像机 + LED 频闪补光灯 + 抱箍吊臂，合并入同一结构网格） ---
  for (const cx of [2.55, 3.35]) {
    // 横臂抱箍 + 竖向吊臂 + 机身-补光灯连接件
    b.addBox(cx, 5.8, 0, 0.13, 0.2, 0.15, armCollar);
    b.addBox(cx, 5.57, -0.01, 0.07, 0.24, 0.08, armBracket);
    b.addBox(cx + 0.17, 5.52, 0.11, 0.14, 0.05, 0.08, armBracket);
    // 白色防雨摄像机机身（朝 +Z 拍摄来车）+ 深色镜头窗 + 遮阳前檐
    b.addBox(cx, 5.49, 0.13, 0.24, 0.16, 0.34, camWhite);
    b.addBox(cx, 5.49, 0.312, 0.18, 0.11, 0.03, camLens);
    b.addBox(cx, 5.6, 0.2, 0.28, 0.035, 0.36, camWhite);
    // LED 频闪补光灯（机身右侧白壳 + 浅灰灯阵面）
    b.addBox(cx + 0.27, 5.5, 0.11, 0.16, 0.2, 0.15, camWhite);
    b.addBox(cx + 0.27, 5.5, 0.19, 0.115, 0.15, 0.025, camStrobe);
  }

  return b.toGeometry();
}

/**
 * 路口悬臂式红绿灯系统：
 *  - 结构（灯杆 + 悬臂 + 灯箱）1 个 InstancedMesh；
 *  - 三色灯盘 1 个 InstancedMesh（MeshBasicMaterial + instanceColor 实现亮/灭）；
 *  - 倒计时数字灯箱 1 个 InstancedMesh（Canvas 图集 + 实例化 UV 偏移）。
 *  合计 3 个 Draw Call；setPhase(group, state, countdown) 按相位组统一切换。
 */
export function createTrafficLightSystem(
  heads: TrafficLightHeadPlacement[],
  options: TrafficLightOptions = {},
): TrafficLightSystem {
  const count = heads.length;
  const capacity = Math.max(1, count);
  const group = new THREE.Group();
  group.name = 'traffic-lights';

  const headMatrices: THREE.Matrix4[] = [];
  const headGroups: number[] = [];
  const groupHeads = new Map<number, number[]>();
  for (let i = 0; i < count; i++) {
    const h = heads[i];
    _tmpEuler.set(0, h.rotation ?? 0, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(h.x, 0, h.z);
    _tmpScale.set(1, 1, 1);
    const m = new THREE.Matrix4().compose(_tmpPos, _tmpQuat, _tmpScale);
    headMatrices.push(m);
    const gid = h.group ?? 0;
    headGroups.push(gid);
    let list = groupHeads.get(gid);
    if (!list) {
      list = [];
      groupHeads.set(gid, list);
    }
    list.push(i);
  }
  const groupIds = Array.from(groupHeads.keys()).sort((a, b) => a - b);

  // --- 结构 ---
  const structureGeometry = buildSignalStructureGeometry();
  const structureTriangles = (structureGeometry.getIndex()?.count ?? 0) / 3;
  const structureMesh = new THREE.InstancedMesh(
    structureGeometry,
    getFurnitureMaterial(),
    capacity,
  );
  structureMesh.name = 'traffic-light-structure';
  structureMesh.frustumCulled = false;
  // Wave 11：信号灯立柱 / 悬臂 / 灯箱结构始终投射清晰阴影（Shots 08 P2-08-3）；
  // 灯盘与倒计时灯箱面片保持不投影（零额外深度 pass 三角形成本）
  structureMesh.castShadow = true;
  for (let i = 0; i < count; i++) structureMesh.setMatrixAt(i, headMatrices[i]);
  structureMesh.count = count;
  structureMesh.instanceMatrix.needsUpdate = true;
  group.add(structureMesh);

  // --- 灯盘（每灯头 3 个，红/黄/绿；中心亮、外圈略暗的 LED 透镜发光核心） ---
  const lensGeometry = new THREE.CircleGeometry(SIGNAL_LENS_RADIUS, 12);
  {
    const posAttr = lensGeometry.getAttribute('position') as THREE.BufferAttribute;
    const lensCol = new Float32Array(posAttr.count * 3);
    for (let i = 0; i < posAttr.count; i++) {
      const r = clamp(Math.hypot(posAttr.getX(i), posAttr.getY(i)) / SIGNAL_LENS_RADIUS, 0, 1);
      const k = 1.0 - 0.28 * r * r;
      lensCol[i * 3] = k;
      lensCol[i * 3 + 1] = k;
      lensCol[i * 3 + 2] = k;
    }
    lensGeometry.setAttribute('color', new THREE.BufferAttribute(lensCol, 3));
  }
  // LED 灯盘材质：纯自发光（漫反射置黑，不受昼夜光照 / 阴影影响，日光下也不会变灰发黑），
  // emissiveIntensity 随 setStreetLampGlow 斜坡在 1.6（午后）→ 4.6（黄昏）间平滑调节。
  // onBeforeCompile 把 totalEmissiveRadiance 乘上 vColor（几何径向渐变 × 实例亮/灭色），
  // 逐实例红/黄/绿 / 熄灭着色仍共享单一材质与 uniform，不增加 Draw Call 或实例色上传。
  const lensMaterial = new THREE.MeshStandardMaterial({
    color: 0x000000,
    roughness: 0.42,
    metalness: 0,
    vertexColors: true,
    emissive: new THREE.Color(0xffffff),
    emissiveIntensity: signalLensIntensity(currentStreetLampRamp),
  });
  lensMaterial.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <emissivemap_fragment>',
      `#include <emissivemap_fragment>
{
  // r188 中 vColor 为 vec4（几何径向渐变 × 实例亮/灭色），取 rgb 作为 LED 发光色
  totalEmissiveRadiance *= vColor.rgb;
}`,
    );
  };
  lensMaterial.customProgramCacheKey = () => 'yutai-traffic-signal-lens-v1';
  const lensMesh = new THREE.InstancedMesh(
    lensGeometry,
    lensMaterial,
    Math.max(1, count * 3),
  );
  lensMesh.name = 'traffic-light-lenses';
  lensMesh.frustumCulled = false;
  const lensLocal = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    for (let slot = 0; slot < 3; slot++) {
      lensLocal.makeTranslation(SIGNAL_HOUSING_X, SIGNAL_LENS_Y[slot], SIGNAL_LENS_Z);
      _tmpMat.copy(headMatrices[i]).multiply(lensLocal);
      lensMesh.setMatrixAt(i * 3 + slot, _tmpMat);
      _tmpColor.setHex(SIGNAL_OFF[slot]).multiplyScalar(SIGNAL_LENS_OFF_NORM);
      lensMesh.setColorAt(i * 3 + slot, _tmpColor);
    }
  }
  lensMesh.count = count * 3;
  lensMesh.instanceMatrix.needsUpdate = true;
  if (lensMesh.instanceColor) lensMesh.instanceColor.needsUpdate = true;
  group.add(lensMesh);

  // --- 倒计时数字灯箱 ---
  const countdownTexture = createCountdownAtlas();
  const countdownGeometry = new THREE.PlaneGeometry(SIGNAL_COUNTDOWN_W, SIGNAL_COUNTDOWN_H);
  const tileArray = new Float32Array(capacity * 2);
  const tileAttr = new THREE.InstancedBufferAttribute(tileArray, 2);
  tileAttr.setUsage(THREE.DynamicDrawUsage);
  countdownGeometry.setAttribute('aTileOffset', tileAttr);
  const countdownMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uAtlas: { value: countdownTexture },
      uTileScale: { value: new THREE.Vector2(0.1, 0.05) },
      uDuskBoost: { value: 1 + SIGNAL_COUNTDOWN_DUSK_BOOST * currentStreetLampRamp },
    },
    vertexShader: `
      attribute vec2 aTileOffset;
      uniform vec2 uTileScale;
      varying vec2 vTileUv;
      void main() {
        vTileUv = vec2( uv.x, 1.0 - uv.y ) * uTileScale + aTileOffset;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4( position, 1.0 );
      }
    `,
    fragmentShader: `
      uniform sampler2D uAtlas;
      uniform float uDuskBoost;
      varying vec2 vTileUv;
      void main() {
        vec3 c = texture2D( uAtlas, vTileUv ).rgb;
        c *= 1.18 * uDuskBoost;
        gl_FragColor = vec4( c, 1.0 );
        #include <colorspace_fragment>
      }
    `,
  });
  const countdownMesh = new THREE.InstancedMesh(
    countdownGeometry,
    countdownMaterial,
    capacity,
  );
  countdownMesh.name = 'traffic-light-countdown';
  countdownMesh.frustumCulled = false;
  lensLocal.makeTranslation(
    SIGNAL_COUNTDOWN_LOCAL.x,
    SIGNAL_COUNTDOWN_LOCAL.y,
    SIGNAL_COUNTDOWN_LOCAL.z,
  );
  for (let i = 0; i < count; i++) {
    _tmpMat.copy(headMatrices[i]).multiply(lensLocal);
    countdownMesh.setMatrixAt(i, _tmpMat);
  }
  countdownMesh.count = count;
  countdownMesh.instanceMatrix.needsUpdate = true;
  group.add(countdownMesh);

  // --- 相位组状态 ---
  interface GroupState {
    state: SignalState;
    countdown: number;
    remaining: number;
    shown: number;
  }
  const states = new Map<number, GroupState>();
  for (const gid of groupIds) {
    states.set(gid, { state: 'red', countdown: 0, remaining: 0, shown: 0 });
  }
  const autoCountdown = options.autoCountdown !== false;

  const writeTile = (headIndex: number, n: number, green: boolean): void => {
    const v = clamp(Math.round(n), 0, 99);
    const col = v % 10;
    const rowWithin = Math.floor(v / 10);
    const row = (green ? 10 : 0) + rowWithin;
    tileArray[headIndex * 2] = col * 0.1;
    tileArray[headIndex * 2 + 1] = row * 0.05;
  };

  const refreshGroup = (gid: number): void => {
    const st = states.get(gid);
    const list = groupHeads.get(gid);
    if (!st || !list) return;
    const slotOn = st.state === 'red' ? 0 : st.state === 'yellow' ? 1 : 2;
    for (const hi of list) {
      for (let slot = 0; slot < 3; slot++) {
        const on = slot === slotOn;
        _tmpColor.setHex(on ? SIGNAL_ON[slot] : SIGNAL_OFF[slot]);
        if (!on) _tmpColor.multiplyScalar(SIGNAL_LENS_OFF_NORM);
        lensMesh.setColorAt(hi * 3 + slot, _tmpColor);
      }
      writeTile(hi, st.shown, st.state === 'green');
    }
    if (lensMesh.instanceColor) lensMesh.instanceColor.needsUpdate = true;
    tileAttr.needsUpdate = true;
  };

  // 初始化所有相位组（红灯）
  for (const gid of groupIds) refreshGroup(gid);

  // 跟随 setStreetLampGlow / 时段切换：统一驱动灯盘 emissiveIntensity 与倒计时灯箱 HDR 增益
  // （逐实例亮/灭色不再随 ramp 重写，切换时段零实例色上传成本）
  const onDuskRamp = (ramp: number): void => {
    lensMaterial.emissiveIntensity = signalLensIntensity(ramp);
    countdownMaterial.uniforms.uDuskBoost.value = 1 + SIGNAL_COUNTDOWN_DUSK_BOOST * ramp;
  };
  streetLampDuskListeners.add(onDuskRamp);

  const setPhase = (gid: number, state: SignalState, countdown?: number): void => {
    const st = states.get(gid);
    if (!st) return;
    st.state = state;
    if (countdown !== undefined) {
      st.countdown = clamp(Math.round(countdown), 0, 99);
      st.remaining = st.countdown;
      st.shown = st.countdown;
    }
    refreshGroup(gid);
  };

  const setCountdown = (gid: number, seconds: number): void => {
    const st = states.get(gid);
    if (!st) return;
    st.countdown = clamp(Math.round(seconds), 0, 99);
    st.remaining = st.countdown;
    st.shown = st.countdown;
    refreshGroup(gid);
  };

  const update = (dt: number): void => {
    if (!autoCountdown) return;
    for (const gid of groupIds) {
      const st = states.get(gid);
      if (!st || st.remaining <= 0) continue;
      st.remaining = Math.max(0, st.remaining - Math.max(0, dt));
      const shown = Math.max(0, Math.ceil(st.remaining - 0.001));
      if (shown !== st.shown) {
        st.shown = shown;
        st.countdown = shown;
        const list = groupHeads.get(gid);
        if (list) {
          for (const hi of list) writeTile(hi, shown, st.state === 'green');
          tileAttr.needsUpdate = true;
        }
      }
    }
  };

  const drawCalls = count > 0 ? 3 : 0;

  return {
    group,
    groups: groupIds,
    setPhase,
    setCountdown,
    getPhase: (gid: number) => {
      const st = states.get(gid);
      return { state: st?.state ?? 'red', countdown: st?.countdown ?? 0 };
    },
    update,
    dispose(): void {
      streetLampDuskListeners.delete(onDuskRamp);
      structureMesh.dispose();
      lensMesh.dispose();
      countdownMesh.dispose();
      structureGeometry.dispose();
      lensGeometry.dispose();
      lensMaterial.dispose();
      countdownGeometry.dispose();
      countdownMaterial.dispose();
      countdownTexture.dispose();
      group.removeFromParent();
    },
    stats: {
      heads: count,
      groups: groupIds.length,
      trianglesPerHead: structureTriangles,
      lensTriangles: count * 3 * ((lensGeometry.getIndex()?.count ?? 0) / 3),
      drawCalls,
    },
  };
}

// ===========================================================================
// 4. 中国标准蓝底白字 T 型路名牌
// ===========================================================================

export interface RoadNameBoard {
  /** 路名，如 “湖陵二路”“鱼新一路”“观鱼大道” */
  name: string;
  /** 左侧方位字，如 “西”“南” */
  low: string;
  /** 右侧方位字，如 “东”“北” */
  high: string;
}

/** 东西向道路路名牌：← 西  路名  东 → */
export function boardEW(name: string): RoadNameBoard {
  return { name, low: '西', high: '东' };
}

/** 南北向道路路名牌：← 南  路名  北 → */
export function boardNS(name: string): RoadNameBoard {
  return { name, low: '南', high: '北' };
}

/** 鱼台县城常用路名预设 */
export const YUTAI_ROAD_NAMES = {
  hulingEast: '湖陵二路',
  hulingWest: '湖陵一路',
  yuxin1: '鱼新一路',
  guanyu: '观鱼大道',
  xiaoxian: '孝贤大道',
} as const;

export interface RoadNameSignPlacement {
  x: number;
  z: number;
  /** 绕 Y 轴旋转（弧度）。默认 0：boardA 面向 ±Z（南北向道路名），boardB 面向 ±X（东西向道路名） */
  rotation?: number;
  /** 面向 ±Z 的路名牌（通常为南北向道路名，南/北） */
  boardA: RoadNameBoard;
  /** 面向 ±X 的路名牌（通常为东西向道路名，西/东） */
  boardB: RoadNameBoard;
}

export interface RoadNameSignSystem {
  group: THREE.Group;
  supportMesh: THREE.InstancedMesh | null;
  boardMesh: THREE.InstancedMesh | null;
  count: number;
  dispose(): void;
  stats: {
    signs: number;
    boards: number;
    trianglesSupport: number;
    trianglesBoards: number;
    drawCalls: number;
  };
}

// Wave 11：2x 高 DPI 路名牌（1024×256 瓦片 × 2 列图集）+ 2.72 × 0.68 m 加大双面牌板。
// 牌面宽高比 4:1 与瓦片一致；物理字号较旧版放大 ~1.7–1.9×；所有象牙白 clamp ≤ 245（零纯白 255）。
const SIGN_BOARD_W = 2.72;
const SIGN_BOARD_H = 0.68;
const SIGN_BOARD_Y_A = 2.98; // 上牌：南北向（绿底白字），面向 ±Z
const SIGN_BOARD_Y_B = 2.28; // 下牌：东西向（蓝底白字），面向 ±X
const SIGN_BOARD_OFFSET = 0.062; // 正 / 反两面牌面距立柱中心（Z 或 X；略大于立柱最大半径，牌面不被杆身穿透）
const SIGN_TILE_W = 1024;
const SIGN_TILE_H = 256;
const SIGN_ATLAS_COLS = 2;

/** 路名牌象牙白（240,242,244 → max 244 ≤ 245；全画布不使用 255 纯白） */
const SIGN_PLATE_IVORY = 'rgb(240, 242, 244)';
const SIGN_PLATE_IVORY_SOFT = 'rgba(240, 242, 244, 0.55)';

/** 常见路名拼音（用于路牌中央下方的高对比拼音行；未知路名自动省略） */
const ROAD_PINYIN: Readonly<Record<string, string>> = {
  湖陵一路: 'HULING 1 RD',
  湖陵二路: 'HULING 2 RD',
  湖陵三路: 'HULING 3 RD',
  湖陵四路: 'HULING 4 RD',
  湖凌三路: 'HULING 3 RD',
  鱼新一路: 'YUXIN 1 RD',
  鱼新二路: 'YUXIN 2 RD',
  观鱼大道: 'GUANYU AVE',
  观鱼大街: 'GUANYU AVE',
  孝贤大道: 'XIAOXIAN AVE',
  北环路: 'BEIHUAN RD',
  北三环路: 'BEI 3RD RING RD',
  西环路: 'XIHUAN RD',
  东环路: 'DONGHUAN RD',
  西支河南路: 'XIZHIHE S. RD',
  西支河北路: 'XIZHIHE N. RD',
  西支河左路: 'XIZHIHE LEFT RD',
  西支河右路: 'XIZHIHE RIGHT RD',
  西支河桥: 'XIZHIHE BRIDGE',
  建设路: 'JIANSHE RD',
  古亭老街: 'GUTING OLD ST',
  谷亭街: 'GUTING ST',
  双拥路: 'SHUANGYONG RD',
  文昌路: 'WENCHANG RD',
  三贤路: 'SANXIAN RD',
  宓子贱路: 'MIZIJIAN RD',
  悯农路: 'MINNONG RD',
  芙蓉路: 'FURONG RD',
  花园路: 'HUAYUAN RD',
  滨湖街: 'BINHU ST',
  稻改路: 'DAOGAI RD',
  古棠路: 'GUTANG RD',
  老城商业街: 'LAOCHENG COMM ST',
};

function buildRoadNameSupportGeometry(): THREE.BufferGeometry {
  const b = new FurnitureBuilder();
  const metal: RGB = rgb(0x8d9396);
  const dark: RGB = rgb(0x686f74);
  const satin: RGB = rgb(0xb8c0c4); // 牌框反光压边（max 196 ≤ 235）
  const bolt: RGB = rgb(0xcfd5d8); // 螺栓帽（max 216）
  const baseStone: RGB = rgb(0xa9aaa2);

  // 基础：混凝土座 + 铸铁法兰 + 四角地脚螺栓
  b.addBox(0, 0.09, 0, 0.36, 0.18, 0.36, baseStone);
  b.addBox(0, 0.21, 0, 0.26, 0.08, 0.26, dark);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.addBox(sx * 0.145, 0.19, sz * 0.145, 0.05, 0.05, 0.05, bolt);
    }
  }
  // 立柱（加高至 3.58 m，支撑 2.72 × 0.68 m 上下双牌面）
  b.addTube(
    [new THREE.Vector3(0, 0.25, 0), new THREE.Vector3(0, 1.8, 0), new THREE.Vector3(0, 3.58, 0)],
    [0.075, 0.062, 0.052],
    8,
    metal,
  );
  // 柱顶宝顶
  coneAt(b, 0, 3.68, 0, 0.09, 0.2, 6, metal, true);
  // 牌面横担（上牌 A 沿 X，下牌 B 沿 Z；藏在正反牌面之间）
  b.addBox(0, SIGN_BOARD_Y_A, 0, 2.36, 0.1, 0.085, dark);
  b.addBox(0, SIGN_BOARD_Y_B, 0, 0.085, 0.1, 2.36, dark);
  // 牌面中心抱箍（薄于牌面间距 ±0.055，不遮挡牌面文字）
  b.addBox(0, SIGN_BOARD_Y_A, 0, 0.2, 0.16, 0.096, dark);
  b.addBox(0, SIGN_BOARD_Y_B, 0, 0.096, 0.16, 0.2, dark);
  // 立柱上下抱箍 + 螺栓耳板
  for (const y of [3.42, 1.84]) {
    b.addBox(0, y, 0, 0.18, 0.1, 0.18, dark);
    b.addBox(0, y, 0.1, 0.14, 0.07, 0.03, bolt);
    b.addBox(0, y, -0.1, 0.14, 0.07, 0.03, bolt);
  }
  // 牌面反光金属压边（subtle reflective rim）：上下牌各自四边框 + 四角螺栓帽
  const halfW = SIGN_BOARD_W / 2;
  const halfH = SIGN_BOARD_H / 2;
  const rimT = 0.045;
  // 上牌 A（面向 ±Z，压边深度 0.13 → 略凸出牌面 ±0.062）
  b.addBox(0, SIGN_BOARD_Y_A + halfH + rimT / 2, 0, SIGN_BOARD_W + rimT * 2, rimT, 0.13, satin);
  b.addBox(0, SIGN_BOARD_Y_A - halfH - rimT / 2, 0, SIGN_BOARD_W + rimT * 2, rimT, 0.13, satin);
  b.addBox(-halfW - rimT / 2, SIGN_BOARD_Y_A, 0, rimT, SIGN_BOARD_H, 0.13, satin);
  b.addBox(halfW + rimT / 2, SIGN_BOARD_Y_A, 0, rimT, SIGN_BOARD_H, 0.13, satin);
  // 下牌 B（面向 ±X）
  b.addBox(0, SIGN_BOARD_Y_B + halfH + rimT / 2, 0, 0.13, rimT, SIGN_BOARD_W + rimT * 2, satin);
  b.addBox(0, SIGN_BOARD_Y_B - halfH - rimT / 2, 0, 0.13, rimT, SIGN_BOARD_W + rimT * 2, satin);
  b.addBox(0, SIGN_BOARD_Y_B, -halfW - rimT / 2, 0.13, SIGN_BOARD_H, rimT, satin);
  b.addBox(0, SIGN_BOARD_Y_B, halfW + rimT / 2, 0.13, SIGN_BOARD_H, rimT, satin);
  // 压边四角螺栓帽（上牌前后 / 下牌左右成对）
  const cornerX = halfW + rimT / 2;
  const cornerY = halfH + rimT / 2;
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      const cx = sx * cornerX;
      const cyA = SIGN_BOARD_Y_A + sy * cornerY;
      const cyB = SIGN_BOARD_Y_B + sy * cornerY;
      b.addBox(cx, cyA, 0.071, 0.04, 0.04, 0.016, bolt);
      b.addBox(cx, cyA, -0.071, 0.04, 0.04, 0.016, bolt);
      b.addBox(0.071, cyB, cx, 0.016, 0.04, 0.04, bolt);
      b.addBox(-0.071, cyB, cx, 0.016, 0.04, 0.04, bolt);
    }
  }
  return b.toGeometry();
}

/** 路牌底色：南北向（绿底 std GB）/ 东西向（蓝底 std GB）双色分幅 */
function roadNameBoardPalette(board: RoadNameBoard): { top: string; bottom: string } {
  const ns =
    board.low === '南' || board.low === '北' || board.high === '南' || board.high === '北';
  return ns
    ? { top: '#1a7f4c', bottom: '#0d5c35' }
    : { top: '#1c64b4', bottom: '#124a92' };
}

function drawRoadNameTile(
  ctx: CanvasRenderingContext2D,
  tileX: number,
  tileY: number,
  board: RoadNameBoard,
): void {
  const w = SIGN_TILE_W;
  const h = SIGN_TILE_H;
  const cy = tileY + h / 2;
  // 国标双色底（南北向绿底 / 东西向蓝底，带轻微竖向渐变增加反光板质感）
  const pal = roadNameBoardPalette(board);
  const bg = ctx.createLinearGradient(tileX, tileY, tileX, tileY + h);
  bg.addColorStop(0, pal.top);
  bg.addColorStop(1, pal.bottom);
  ctx.fillStyle = bg;
  ctx.fillRect(tileX, tileY, w, h);

  // 象牙白外框 + 内细线（clamped ≤ 245，绝不使用 #ffffff）
  ctx.strokeStyle = SIGN_PLATE_IVORY;
  ctx.lineWidth = 12;
  ctx.strokeRect(tileX + 10, tileY + 10, w - 20, h - 20);
  ctx.strokeStyle = SIGN_PLATE_IVORY_SOFT;
  ctx.lineWidth = 3;
  ctx.strokeRect(tileX + 25, tileY + 25, w - 50, h - 50);

  // 左右方位区与中央路名区的细分隔线
  ctx.strokeStyle = SIGN_PLATE_IVORY_SOFT;
  ctx.lineWidth = 4;
  ctx.beginPath();
  ctx.moveTo(tileX + 226, tileY + 34);
  ctx.lineTo(tileX + 226, tileY + h - 34);
  ctx.moveTo(tileX + w - 226, tileY + 34);
  ctx.lineTo(tileX + w - 226, tileY + h - 34);
  ctx.stroke();

  const fontStack =
    '"PingFang SC","Microsoft YaHei","Noto Sans SC","Source Han Sans SC",Arial,sans-serif';

  // 矢量方向箭头（粗圆头箭杆 + 实心三角箭头，任意 DPI 下保持锐利）
  const drawArrow = (dir: -1 | 1, cx: number, ay: number): void => {
    const tail = cx - dir * 30;
    const headBase = cx + dir * 8;
    const tip = cx + dir * 32;
    ctx.save();
    ctx.strokeStyle = SIGN_PLATE_IVORY;
    ctx.fillStyle = SIGN_PLATE_IVORY;
    ctx.lineWidth = 15;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(tail, ay);
    ctx.lineTo(headBase, ay);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(tip, ay);
    ctx.lineTo(headBase, ay - 27);
    ctx.lineTo(headBase, ay + 27);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };

  ctx.fillStyle = SIGN_PLATE_IVORY;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  // 左方位字（西 / 南）+ 左向箭头
  ctx.font = `bold 130px ${fontStack}`;
  ctx.fillText(board.low, tileX + 156, cy + 2);
  drawArrow(-1, tileX + 58, cy);

  // 右方位字（东 / 北）+ 右向箭头
  ctx.fillText(board.high, tileX + w - 156, cy + 2);
  drawArrow(1, tileX + w - 58, cy);

  // 中央路名：自动缩放至中央区（目标 ~132px 粗黑体 ≈ 旧版 52px 的 2x 物理观感）
  const pinyin = ROAD_PINYIN[board.name];
  const nameCy = tileY + (pinyin ? 98 : 128);
  let nameFont = 150;
  ctx.font = `bold ${nameFont}px ${fontStack}`;
  while (ctx.measureText(board.name).width > 528 && nameFont > 88) {
    nameFont -= 4;
    ctx.font = `bold ${nameFont}px ${fontStack}`;
  }
  ctx.fillText(board.name, tileX + w / 2, nameCy);

  // 拼音副行（增强方向感与现代市政观感；未知路名省略）
  if (pinyin) {
    let pyFont = 38;
    ctx.font = `bold ${pyFont}px ${fontStack}`;
    while (ctx.measureText(pinyin).width > 512 && pyFont > 24) {
      pyFont -= 2;
      ctx.font = `bold ${pyFont}px ${fontStack}`;
    }
    ctx.fillStyle = 'rgba(240, 242, 244, 0.82)';
    ctx.fillText(pinyin, tileX + w / 2, tileY + 204);
  }
}

function createRoadNameAtlas(boards: RoadNameBoard[]): {
  texture: THREE.Texture;
  tileScale: THREE.Vector2;
  offsets: Map<string, [number, number]>;
} {
  const offsets = new Map<string, [number, number]>();
  const unique: RoadNameBoard[] = [];
  for (const bd of boards) {
    const key = `${bd.name}|${bd.low}|${bd.high}`;
    if (!offsets.has(key)) {
      offsets.set(key, [0, 0]);
      unique.push(bd);
    }
  }
  const rows = Math.max(1, Math.ceil(unique.length / SIGN_ATLAS_COLS));
  const canvasW = SIGN_ATLAS_COLS * SIGN_TILE_W;
  const canvasH = rows * SIGN_TILE_H;
  const tileScale = new THREE.Vector2(SIGN_TILE_W / canvasW, SIGN_TILE_H / canvasH);

  if (typeof document === 'undefined') {
    const data = new Uint8Array([21, 82, 158, 255]);
    const t = new THREE.DataTexture(data, 1, 1);
    t.needsUpdate = true;
    return { texture: t, tileScale: new THREE.Vector2(1, 1), offsets };
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const data = new Uint8Array([21, 82, 158, 255]);
    const t = new THREE.DataTexture(data, 1, 1);
    t.needsUpdate = true;
    return { texture: t, tileScale: new THREE.Vector2(1, 1), offsets };
  }
  for (let i = 0; i < unique.length; i++) {
    const key = `${unique[i].name}|${unique[i].low}|${unique[i].high}`;
    const col = i % SIGN_ATLAS_COLS;
    const row = Math.floor(i / SIGN_ATLAS_COLS);
    offsets.set(key, [col * tileScale.x, row * tileScale.y]);
    drawRoadNameTile(ctx, col * SIGN_TILE_W, row * SIGN_TILE_H, unique[i]);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return { texture, tileScale, offsets };
}

/**
 * T 型路名牌：立柱+托架 1 个 InstancedMesh，牌面（每处 4 面：A/B 两面正反）1 个 InstancedMesh。
 * 牌面使用 Canvas 图集 + 实例化 UV 偏移，支持任意路名/方位字，合计 2 个 Draw Call。
 */
export function createRoadNameSigns(
  placements: RoadNameSignPlacement[],
  options: { castShadow?: boolean } = {},
): RoadNameSignSystem {
  const count = placements.length;
  const group = new THREE.Group();
  group.name = 'road-name-signs';

  if (count === 0) {
    return {
      group,
      supportMesh: null,
      boardMesh: null,
      count: 0,
      dispose(): void {
        group.removeFromParent();
      },
      stats: {
        signs: 0,
        boards: 0,
        trianglesSupport: 0,
        trianglesBoards: 0,
        drawCalls: 0,
      },
    };
  }

  // 收集图集所需牌面
  const allBoards: RoadNameBoard[] = [];
  for (const p of placements) {
    allBoards.push(p.boardA, p.boardB);
  }
  const { texture, tileScale, offsets } = createRoadNameAtlas(allBoards);

  // --- 立柱结构 ---
  const supportGeometry = buildRoadNameSupportGeometry();
  const supportTriangles = (supportGeometry.getIndex()?.count ?? 0) / 3;
  const supportMesh = new THREE.InstancedMesh(
    supportGeometry,
    getFurnitureMaterial(),
    count,
  );
  supportMesh.name = 'road-name-support';
  supportMesh.frustumCulled = false;
  // Wave 11：路名牌立柱 + 牌面均参与投影（Shots 08 & 13 阳光人行道上的杆 / 牌阴影）
  supportMesh.castShadow = true;

  // --- 牌面实例（每处 4 面：boardA 正/反，boardB 正/反） ---
  const boardGeometry = new THREE.PlaneGeometry(SIGN_BOARD_W, SIGN_BOARD_H);
  const boardCount = count * 4;
  const boardTile = new Float32Array(boardCount * 2);
  const boardTileAttr = new THREE.InstancedBufferAttribute(boardTile, 2);
  boardGeometry.setAttribute('aTileOffset', boardTileAttr);

  const boardMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uAtlas: { value: texture },
      uTileScale: { value: tileScale },
    },
    vertexShader: `
      attribute vec2 aTileOffset;
      uniform vec2 uTileScale;
      varying vec2 vTileUv;
      void main() {
        vTileUv = vec2( uv.x, 1.0 - uv.y ) * uTileScale + aTileOffset;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4( position, 1.0 );
      }
    `,
    fragmentShader: `
      uniform sampler2D uAtlas;
      varying vec2 vTileUv;
      void main() {
        vec3 c = texture2D( uAtlas, vTileUv ).rgb;
        gl_FragColor = vec4( c, 1.0 );
        #include <colorspace_fragment>
      }
    `,
  });
  const boardMesh = new THREE.InstancedMesh(boardGeometry, boardMaterial, boardCount);
  boardMesh.name = 'road-name-boards';
  boardMesh.frustumCulled = false;
  // 牌面为单面 Plane：阴影深度材质需双面渲染才能从任一侧形成清晰牌板投影
  boardMaterial.shadowSide = THREE.DoubleSide;
  boardMesh.castShadow = true;

  // 四个牌面在路牌本地的 [dx, dy, dz, yaw]：
  // 每个方向一块独立 Plane，法线朝外、UV 正读（无负缩放 / 无镜像 UV）——
  // 正面 yaw 0 / π 与侧面 yaw ±π/2 均使画布左→右对应观看者左→右，正反两面文字全部正读。
  const boardSpecs: Array<{ ax: number; y: number; z: number; yaw: number; which: 'A' | 'B' }> = [
    { ax: 0, y: SIGN_BOARD_Y_A, z: SIGN_BOARD_OFFSET, yaw: 0, which: 'A' },
    { ax: 0, y: SIGN_BOARD_Y_A, z: -SIGN_BOARD_OFFSET, yaw: Math.PI, which: 'A' },
    { ax: SIGN_BOARD_OFFSET, y: SIGN_BOARD_Y_B, z: 0, yaw: Math.PI / 2, which: 'B' },
    { ax: -SIGN_BOARD_OFFSET, y: SIGN_BOARD_Y_B, z: 0, yaw: -Math.PI / 2, which: 'B' },
  ];

  for (let i = 0; i < count; i++) {
    const p = placements[i];
    _tmpEuler.set(0, p.rotation ?? 0, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(p.x, 0, p.z);
    _tmpScale.set(1, 1, 1);
    const headMat = new THREE.Matrix4().compose(_tmpPos, _tmpQuat, _tmpScale);
    supportMesh.setMatrixAt(i, headMat);

    for (let s = 0; s < 4; s++) {
      const spec = boardSpecs[s];
      const board = spec.which === 'A' ? p.boardA : p.boardB;
      const key = `${board.name}|${board.low}|${board.high}`;
      const off = offsets.get(key) ?? [0, 0];
      const idx = i * 4 + s;
      boardTile[idx * 2] = off[0];
      boardTile[idx * 2 + 1] = off[1];

      _tmpEuler.set(0, spec.yaw, 0);
      _tmpQuat.setFromEuler(_tmpEuler);
      _tmpPos.set(spec.ax, spec.y, spec.z);
      _tmpScale.set(1, 1, 1);
      _tmpMatB.compose(_tmpPos, _tmpQuat, _tmpScale);
      _tmpMat.copy(headMat).multiply(_tmpMatB);
      boardMesh.setMatrixAt(idx, _tmpMat);
    }
  }
  supportMesh.count = count;
  supportMesh.instanceMatrix.needsUpdate = true;
  boardMesh.count = boardCount;
  boardMesh.instanceMatrix.needsUpdate = true;
  boardTileAttr.needsUpdate = true;

  group.add(supportMesh, boardMesh);

  return {
    group,
    supportMesh,
    boardMesh,
    count,
    dispose(): void {
      supportMesh.dispose();
      boardMesh.dispose();
      supportGeometry.dispose();
      boardGeometry.dispose();
      boardMaterial.dispose();
      texture.dispose();
      group.removeFromParent();
    },
    stats: {
      signs: count,
      boards: boardCount,
      trianglesSupport: count * supportTriangles,
      trianglesBoards: boardCount * 2,
      drawCalls: 2,
    },
  };
}

// ===========================================================================
// 4b. 中国市政标准蓝底白字悬臂指路牌 / L 型指路龙门架（Wave 12，2 Draw Calls）
// ===========================================================================

export type DirectionArrowKind = 'up' | 'left' | 'right' | 'both' | 'up-left' | 'up-right';

export interface OverheadDirectionSignBoard {
  /** 主要路名 / 目的地，如 “湖陵二路”“孝贤广场”“县政府” */
  name: string;
  /** 可选拼音；省略时自动查 ROAD_PINYIN / PLACE_PINYIN（未命中则只显示中文） */
  pinyin?: string;
  /** 方向箭头（默认 'up' 直行） */
  arrow?: DirectionArrowKind;
  /** 可选距离标识，如 “500m”“1.2km” */
  distance?: string;
}

export interface OverheadDirectionSignPlacement {
  x: number;
  z: number;
  /** 绕 Y 轴旋转（弧度）。默认 0：悬臂沿本地 +X 伸出，牌面朝向本地 +Z（迎向来车 / 骑行者） */
  rotation?: number;
  /** 牌面内容（上下最多 2 行；超过 2 行只取前 2 行） */
  boards: OverheadDirectionSignBoard[];
}

export interface OverheadDirectionSignsOptions {
  castShadow?: boolean;
  name?: string;
}

export interface OverheadDirectionSignSystem {
  group: THREE.Group;
  supportMesh: THREE.InstancedMesh | null;
  boardMesh: THREE.InstancedMesh | null;
  count: number;
  dispose(): void;
  stats: {
    signs: number;
    boards: number;
    trianglesSupport: number;
    trianglesBoards: number;
    drawCalls: number;
  };
}

/** 牌面标准尺寸（m）：4.8 × 2.4（2:1，最多上下 2 行路名 / 目的地） */
const GANTRY_BOARD_W = 4.8;
const GANTRY_BOARD_H = 2.4;
/** 牌面中心横向偏移（立柱 x=0，悬臂沿 +X）；牌底净空 5.20 m ≥ 5.2 m */
const GANTRY_BOARD_CX = 4.6;
const GANTRY_BOARD_CY = 6.46;
const GANTRY_ARM_Y = 7.88;
/** 高 DPI 图集瓦片：1024 × 512（2x） */
const GANTRY_TILE_W = 1024;
const GANTRY_TILE_H = 512;
const GANTRY_ATLAS_COLS = 2;
/** 象牙白（240,242,244 ≤ 245，零纯白） */
const GANTRY_IVORY = 'rgb(240, 242, 244)';
const GANTRY_IVORY_SOFT = 'rgba(240, 242, 244, 0.72)';
const GANTRY_FONT_STACK =
  '"PingFang SC","Microsoft YaHei","Noto Sans SC","Source Han Sans SC",Arial,sans-serif';

/** 目的地 / 地标拼音补充（常见于指路牌） */
const PLACE_PINYIN: Readonly<Record<string, string>> = {
  县政府: 'COUNTY GOVT',
  孝贤广场: 'XIAOXIAN SQUARE',
  孝贤阁: 'XIAOXIAN PAVILION',
  西支河大桥: 'XIZHIHE BRIDGE',
  鱼台一中: 'YUTAI NO.1 MIDDLE SCHOOL',
  老汽车站: 'OLD BUS STATION',
  人民商场: "PEOPLE'S MARKET",
  观鱼台: 'GUANYU TERRACE',
  鱼台县: 'YUTAI COUNTY',
};

function overheadSignPinyin(board: OverheadDirectionSignBoard): string {
  return board.pinyin ?? ROAD_PINYIN[board.name] ?? PLACE_PINYIN[board.name] ?? '';
}

function gantryTileKey(rows: readonly OverheadDirectionSignBoard[]): string {
  return JSON.stringify(
    rows.map((r) => [r.name, r.arrow ?? 'up', r.distance ?? '', r.pinyin ?? '']),
  );
}

function buildOverheadSignSupportGeometry(): THREE.BufferGeometry {
  const b = new FurnitureBuilder();
  const galv: RGB = rgb(0x8f979b); // 镀锌钢立柱 / 悬臂
  const galvDark: RGB = rgb(0x6a7276);
  const galvLight: RGB = rgb(0xb4bcc0); // 反光压边 / 抱箍耳板
  const baseConcrete: RGB = rgb(0x9a9b95);
  const frameDark: RGB = rgb(0x3a4147);
  const bolt: RGB = rgb(0xd0d6d8);

  // 混凝土基座 + 法兰锚固底板 + 4 颗地脚螺栓 + 杆脚加强三角筋
  b.addBox(0, 0.1, 0, 0.92, 0.2, 0.92, baseConcrete);
  b.addBox(0, 0.25, 0, 0.64, 0.1, 0.64, galvDark);
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.addBox(sx * 0.25, 0.33, sz * 0.25, 0.07, 0.08, 0.07, bolt);
    }
  }
  for (const sx of [-1, 1]) {
    b.addBox(sx * 0.2, 0.42, 0, 0.05, 0.22, 0.1, galvDark);
    b.addBox(0, 0.42, sx * 0.2, 0.1, 0.22, 0.05, galvDark);
  }
  // 八角镀锌钢立柱（高 8.2 m，radial 8）+ 柱脚装饰法兰箍 + 柱顶球冠
  b.addTube(
    [new THREE.Vector3(0, 0.3, 0), new THREE.Vector3(0, 4.4, 0), new THREE.Vector3(0, 8.2, 0)],
    [0.19, 0.165, 0.135],
    8,
    galv,
  );
  b.addBox(0, 0.58, 0, 0.44, 0.12, 0.44, galvDark);
  b.addBox(0, 1.45, 0, 0.4, 0.08, 0.4, galvDark);
  coneAt(b, 0, 8.32, 0, 0.16, 0.24, 8, galv, true);
  // 水平悬臂（y = 7.88 m，净空 ≥ 5.2 m）+ 斜撑管 + 端封盖
  b.addTube(
    [new THREE.Vector3(0.1, GANTRY_ARM_Y, 0), new THREE.Vector3(7.45, GANTRY_ARM_Y, 0)],
    [0.115, 0.08],
    8,
    galv,
  );
  b.addBox(7.47, GANTRY_ARM_Y, 0, 0.06, 0.2, 0.2, galvDark);
  b.addTube(
    [new THREE.Vector3(0.14, 6.35, 0), new THREE.Vector3(2.45, GANTRY_ARM_Y - 0.05, 0)],
    [0.075, 0.058],
    6,
    galv,
  );
  // 柱-臂抱箍 / 斜撑抱箍
  b.addBox(0, GANTRY_ARM_Y, 0, 0.46, 0.3, 0.46, galvDark);
  b.addBox(0, GANTRY_ARM_Y, 0.24, 0.36, 0.2, 0.04, galvLight);
  b.addBox(0, GANTRY_ARM_Y, -0.24, 0.36, 0.2, 0.04, galvLight);
  b.addBox(0, 6.35, 0, 0.4, 0.14, 0.4, galvDark);
  b.addBox(2.45, GANTRY_ARM_Y, 0, 0.16, 0.22, 0.24, galvDark);
  // 牌面吊架：两道横臂抱箍 + 竖向吊杆连接牌顶（x = cx ± 1.7）
  for (const bx of [GANTRY_BOARD_CX - 1.7, GANTRY_BOARD_CX + 1.7]) {
    b.addBox(bx, GANTRY_ARM_Y, 0, 0.16, 0.24, 0.26, galvDark);
    b.addBox(bx, GANTRY_ARM_Y - 0.22, 0, 0.09, 0.44, 0.12, galvDark);
    b.addBox(bx, GANTRY_ARM_Y, 0.15, 0.1, 0.1, 0.05, bolt);
  }
  // 牌面背板箱体（深色铝背板，正面 z=+0.04；牌面 Plane 位于 z=+0.046）
  const bhw = GANTRY_BOARD_W / 2;
  const bhh = GANTRY_BOARD_H / 2;
  const cxB = GANTRY_BOARD_CX;
  const cyB = GANTRY_BOARD_CY;
  b.addBox(cxB, cyB, 0, GANTRY_BOARD_W, GANTRY_BOARD_H, 0.08, frameDark);
  // 四周镀锌反光压边（略凸出背板，包围牌面四边）
  const rimT = 0.06;
  b.addBox(cxB, cyB + bhh + rimT / 2, 0, GANTRY_BOARD_W + rimT * 2, rimT, 0.14, galvLight);
  b.addBox(cxB, cyB - bhh - rimT / 2, 0, GANTRY_BOARD_W + rimT * 2, rimT, 0.14, galvLight);
  b.addBox(cxB - bhw - rimT / 2, cyB, 0, rimT, GANTRY_BOARD_H, 0.14, galvLight);
  b.addBox(cxB + bhw + rimT / 2, cyB, 0, rimT, GANTRY_BOARD_H, 0.14, galvLight);
  // 背面横向加强槽钢 + 竖向龙骨 + 四角螺栓帽
  b.addBox(cxB, cyB + 0.55, -0.055, GANTRY_BOARD_W - 0.2, 0.08, 0.03, galvDark);
  b.addBox(cxB, cyB - 0.55, -0.055, GANTRY_BOARD_W - 0.2, 0.08, 0.03, galvDark);
  b.addBox(cxB - 1.2, cyB, -0.055, 0.07, GANTRY_BOARD_H - 0.2, 0.03, galvDark);
  b.addBox(cxB + 1.2, cyB, -0.055, 0.07, GANTRY_BOARD_H - 0.2, 0.03, galvDark);
  for (const sx of [-1, 1]) {
    for (const sy of [-1, 1]) {
      b.addBox(cxB + sx * (bhw + rimT / 2), cyB + sy * (bhh + rimT / 2), 0.075, 0.05, 0.05, 0.02, bolt);
    }
  }
  return b.toGeometry();
}

function drawDirectionArrow(
  ctx: CanvasRenderingContext2D,
  kind: DirectionArrowKind,
  cx: number,
  cy: number,
): void {
  const drawOne = (angle: number, scale: number, ox: number, oy: number): void => {
    ctx.save();
    ctx.translate(cx + ox, cy + oy);
    ctx.rotate(angle);
    ctx.scale(scale, scale);
    ctx.strokeStyle = GANTRY_IVORY;
    ctx.fillStyle = GANTRY_IVORY;
    ctx.lineWidth = 26;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(0, 46);
    ctx.lineTo(0, -8);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, -66);
    ctx.lineTo(-36, -6);
    ctx.lineTo(36, -6);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  };
  switch (kind) {
    case 'left':
      drawOne(-Math.PI / 2, 1, 0, 0);
      break;
    case 'right':
      drawOne(Math.PI / 2, 1, 0, 0);
      break;
    case 'up-left':
      drawOne(-Math.PI / 4, 0.92, 0, 0);
      break;
    case 'up-right':
      drawOne(Math.PI / 4, 0.92, 0, 0);
      break;
    case 'both':
      drawOne(-Math.PI / 2, 0.66, -42, 0);
      drawOne(Math.PI / 2, 0.66, 42, 0);
      break;
    case 'up':
    default:
      drawOne(0, 1, 0, 0);
      break;
  }
}

function drawOverheadSignTile(
  ctx: CanvasRenderingContext2D,
  tileX: number,
  tileY: number,
  rows: readonly OverheadDirectionSignBoard[],
): void {
  const w = GANTRY_TILE_W;
  const h = GANTRY_TILE_H;
  // 中国市政交通蓝底（#0e4d9a 基色 + 顶部微亮渐变）
  const bg = ctx.createLinearGradient(tileX, tileY, tileX, tileY + h);
  bg.addColorStop(0, '#1658aa');
  bg.addColorStop(0.45, '#1152a0');
  bg.addColorStop(1, '#0e4d9a');
  ctx.fillStyle = bg;
  ctx.fillRect(tileX, tileY, w, h);

  // 双道象牙白边框（≤244，零纯白）
  ctx.strokeStyle = GANTRY_IVORY;
  ctx.lineWidth = 16;
  ctx.strokeRect(tileX + 11, tileY + 11, w - 22, h - 22);
  ctx.strokeStyle = GANTRY_IVORY_SOFT;
  ctx.lineWidth = 4;
  ctx.strokeRect(tileX + 29, tileY + 29, w - 58, h - 58);

  const list = rows.slice(0, 2);
  const count = list.length;
  if (count === 0) return;
  const rowCenters = count === 1 ? [h / 2] : [142, 370];
  if (count === 2) {
    ctx.strokeStyle = 'rgba(240, 242, 244, 0.38)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(tileX + 52, tileY + h / 2);
    ctx.lineTo(tileX + w - 52, tileY + h / 2);
    ctx.stroke();
  }

  ctx.textBaseline = 'middle';
  for (let r = 0; r < count; r++) {
    const row = list[r]!;
    const cy = tileY + rowCenters[r]!;
    // 左侧方向箭头（矢量粗箭头）
    drawDirectionArrow(ctx, row.arrow ?? 'up', tileX + 112, cy);
    // 中央路名 / 目的地 + 拼音副行
    const hasDist = Boolean(row.distance);
    const nameCx = tileX + (hasDist ? 530 : 586);
    const maxW = hasDist ? 530 : 640;
    const pinyin = overheadSignPinyin(row);
    const nameY = cy - (pinyin ? 30 : 0);
    let nameFont = count === 1 ? 186 : 152;
    ctx.textAlign = 'center';
    ctx.fillStyle = GANTRY_IVORY;
    ctx.font = `bold ${nameFont}px ${GANTRY_FONT_STACK}`;
    while (ctx.measureText(row.name).width > maxW && nameFont > 76) {
      nameFont -= 4;
      ctx.font = `bold ${nameFont}px ${GANTRY_FONT_STACK}`;
    }
    ctx.fillText(row.name, nameCx, nameY);
    if (pinyin) {
      let pyFont = count === 1 ? 60 : 48;
      ctx.font = `bold ${pyFont}px ${GANTRY_FONT_STACK}`;
      while (ctx.measureText(pinyin).width > maxW - 10 && pyFont > 26) {
        pyFont -= 2;
        ctx.font = `bold ${pyFont}px ${GANTRY_FONT_STACK}`;
      }
      ctx.fillStyle = 'rgba(240, 242, 244, 0.88)';
      ctx.fillText(pinyin, nameCx, cy + (count === 1 ? 88 : 66));
      ctx.fillStyle = GANTRY_IVORY;
    }
    // 右侧距离牌
    if (hasDist && row.distance) {
      let dFont = count === 1 ? 88 : 72;
      ctx.font = `bold ${dFont}px ${GANTRY_FONT_STACK}`;
      while (ctx.measureText(row.distance).width > 190 && dFont > 40) {
        dFont -= 4;
        ctx.font = `bold ${dFont}px ${GANTRY_FONT_STACK}`;
      }
      ctx.fillStyle = GANTRY_IVORY;
      ctx.fillText(row.distance, tileX + w - 142, cy);
    }
  }
}

function createOverheadSignAtlas(rowsList: OverheadDirectionSignBoard[][]): {
  texture: THREE.Texture;
  tileScale: THREE.Vector2;
  offsets: Map<string, [number, number]>;
} {
  const offsets = new Map<string, [number, number]>();
  const unique: OverheadDirectionSignBoard[][] = [];
  const uniqueKeys: string[] = [];
  for (const rows of rowsList) {
    const key = gantryTileKey(rows);
    if (!offsets.has(key)) {
      offsets.set(key, [0, 0]);
      unique.push(rows);
      uniqueKeys.push(key);
    }
  }
  const tileCols = GANTRY_ATLAS_COLS;
  const tileRows = Math.max(1, Math.ceil(unique.length / tileCols));
  const canvasW = tileCols * GANTRY_TILE_W;
  const canvasH = tileRows * GANTRY_TILE_H;
  const tileScale = new THREE.Vector2(GANTRY_TILE_W / canvasW, GANTRY_TILE_H / canvasH);

  if (typeof document === 'undefined') {
    const data = new Uint8Array([14, 77, 154, 255]);
    const t = new THREE.DataTexture(data, 1, 1);
    t.needsUpdate = true;
    return { texture: t, tileScale: new THREE.Vector2(1, 1), offsets };
  }
  const canvas = document.createElement('canvas');
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    const data = new Uint8Array([14, 77, 154, 255]);
    const t = new THREE.DataTexture(data, 1, 1);
    t.needsUpdate = true;
    return { texture: t, tileScale: new THREE.Vector2(1, 1), offsets };
  }
  for (let i = 0; i < unique.length; i++) {
    const key = uniqueKeys[i]!;
    const col = i % tileCols;
    const row = Math.floor(i / tileCols);
    offsets.set(key, [col * tileScale.x, row * tileScale.y]);
    drawOverheadSignTile(ctx, col * GANTRY_TILE_W, row * GANTRY_TILE_H, unique[i]!);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return { texture, tileScale, offsets };
}

/**
 * 中国市政标准蓝底白字悬臂指路牌 / L 型指路龙门架（2 Draw Calls）：
 *  - `overhead-sign-support`：八角镀锌立柱 + 法兰基座 + 水平悬臂（y=7.88 m）+ 斜撑 + 背板/压边/吊架；
 *  - `overhead-sign-boards`：2x 高 DPI 图集（1024×512 瓦片）牌面 Plane，每处 1 个朝 +Z 的正读面。
 * 牌面零镜像保证：PlaneGeometry 仅正缩放（scale 1），UV x 不翻转，`vTileUv = vec2(uv.x, 1 - uv.y) * tileScale + offset`
 * 且纹理 `flipY = false` → 画布左→右 = 观看者左→右；任意 placement.rotation 仅整体绕 Y 旋转，不产生镜像。
 */
export function createOverheadDirectionSigns(
  placements: OverheadDirectionSignPlacement[],
  options: OverheadDirectionSignsOptions = {},
): OverheadDirectionSignSystem {
  const count = placements.length;
  const group = new THREE.Group();
  group.name = options.name ?? 'overhead-direction-signs';

  if (count === 0) {
    return {
      group,
      supportMesh: null,
      boardMesh: null,
      count: 0,
      dispose(): void {
        group.removeFromParent();
      },
      stats: {
        signs: 0,
        boards: 0,
        trianglesSupport: 0,
        trianglesBoards: 0,
        drawCalls: 0,
      },
    };
  }

  const rowLists: OverheadDirectionSignBoard[][] = [];
  const keys: string[] = [];
  for (const p of placements) {
    const rows = (p.boards ?? []).slice(0, 2);
    rowLists.push(rows);
    keys.push(gantryTileKey(rows));
  }
  const { texture, tileScale, offsets } = createOverheadSignAtlas(rowLists);

  // --- 支撑结构（立柱 + 悬臂 + 背板框架） ---
  const supportGeometry = buildOverheadSignSupportGeometry();
  const supportTriangles = (supportGeometry.getIndex()?.count ?? 0) / 3;
  const supportMesh = new THREE.InstancedMesh(supportGeometry, getFurnitureMaterial(), count);
  supportMesh.name = 'overhead-sign-support';
  supportMesh.frustumCulled = false;
  supportMesh.castShadow = options.castShadow ?? true;

  // --- 牌面（每处 1 个朝 +Z 的正读 Plane，图集偏移逐实例） ---
  const boardGeometry = new THREE.PlaneGeometry(GANTRY_BOARD_W, GANTRY_BOARD_H);
  const boardTile = new Float32Array(count * 2);
  const boardTileAttr = new THREE.InstancedBufferAttribute(boardTile, 2);
  boardGeometry.setAttribute('aTileOffset', boardTileAttr);

  const boardMaterial = new THREE.ShaderMaterial({
    uniforms: {
      uAtlas: { value: texture },
      uTileScale: { value: tileScale },
    },
    vertexShader: `
      attribute vec2 aTileOffset;
      uniform vec2 uTileScale;
      varying vec2 vTileUv;
      void main() {
        vTileUv = vec2( uv.x, 1.0 - uv.y ) * uTileScale + aTileOffset;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4( position, 1.0 );
      }
    `,
    fragmentShader: `
      uniform sampler2D uAtlas;
      varying vec2 vTileUv;
      void main() {
        vec3 c = texture2D( uAtlas, vTileUv ).rgb;
        gl_FragColor = vec4( c, 1.0 );
        #include <colorspace_fragment>
      }
    `,
  });
  const boardMesh = new THREE.InstancedMesh(boardGeometry, boardMaterial, count);
  boardMesh.name = 'overhead-sign-boards';
  boardMesh.frustumCulled = false;
  boardMaterial.shadowSide = THREE.DoubleSide;
  boardMesh.castShadow = options.castShadow ?? true;

  const headMat = new THREE.Matrix4();
  const localMat = new THREE.Matrix4();
  for (let i = 0; i < count; i++) {
    const p = placements[i]!;
    _tmpEuler.set(0, p.rotation ?? 0, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(p.x, 0, p.z);
    _tmpScale.set(1, 1, 1);
    headMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    supportMesh.setMatrixAt(i, headMat);

    const off = offsets.get(keys[i]!) ?? [0, 0];
    boardTile[i * 2] = off[0];
    boardTile[i * 2 + 1] = off[1];

    _tmpQuat.identity();
    _tmpPos.set(GANTRY_BOARD_CX, GANTRY_BOARD_CY, 0.046);
    _tmpScale.set(1, 1, 1);
    localMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    _tmpMat.copy(headMat).multiply(localMat);
    boardMesh.setMatrixAt(i, _tmpMat);
  }
  supportMesh.count = count;
  supportMesh.instanceMatrix.needsUpdate = true;
  boardMesh.count = count;
  boardMesh.instanceMatrix.needsUpdate = true;
  boardTileAttr.needsUpdate = true;

  group.add(supportMesh, boardMesh);

  return {
    group,
    supportMesh,
    boardMesh,
    count,
    dispose(): void {
      supportMesh.dispose();
      boardMesh.dispose();
      supportGeometry.dispose();
      boardGeometry.dispose();
      boardMaterial.dispose();
      texture.dispose();
      group.removeFromParent();
    },
    stats: {
      signs: count,
      boards: count,
      trianglesSupport: count * supportTriangles,
      trianglesBoards: count * 2,
      drawCalls: 2,
    },
  };
}

// ===========================================================================
// 5. 西支河石望柱护栏（模组 2.0 m）
// ===========================================================================

export const STONE_BALUSTRADE_MODULE_LENGTH = 2.0;

/** 构建单节 2.0 m 石望柱护栏：望柱 + 宝珠柱头 + 上下横梁 + 浮雕栏板 */
export function buildStoneBalustradeKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const stoneA: RGB = rgb(0xb9b5a8);
  const stoneB: RGB = rgb(0xcbc7ba);
  const stoneDark: RGB = rgb(0x98948a);
  const moss: RGB = rgb(0x8e9181);

  // 望柱底座（与柱身）
  b.addBox(0, 0.08, 0, 0.36, 0.16, 0.36, stoneDark);
  b.addBox(0, 0.65, 0, 0.25, 0.98, 0.25, stoneA);
  // 柱颈 + 宝珠柱头
  b.addBox(0, 1.17, 0, 0.31, 0.07, 0.31, stoneB);
  const bead = new THREE.IcosahedronGeometry(0.105, 0);
  _tmpMat.makeTranslation(0, 1.32, 0);
  b.add(bead, _tmpMat, stoneB);
  bead.dispose();
  // 柱头下方小须弥座
  coneAt(b, 0, 1.24, 0, 0.13, 0.08, 6, stoneA, false);
  // 柱脚苔渍
  b.addBox(0, 0.2, 0, 0.27, 0.08, 0.27, moss);

  // 下横梁（地栿）
  b.addBox(0, 0.15, 0, 2.0, 0.14, 0.24, stoneDark);
  // 栏板（素面） + 凸起浮雕芯板
  b.addBox(0, 0.55, 0, 1.74, 0.66, 0.12, stoneA);
  b.addBox(0, 0.55, 0, 1.2, 0.42, 0.15, stoneB);
  // 上横梁（寻杖）
  b.addBox(0, 0.94, 0, 1.8, 0.13, 0.26, stoneB);

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
    moduleLength: STONE_BALUSTRADE_MODULE_LENGTH,
  };
}

/** 沿西支河岸线按 2.0 m 模数批量铺设石望柱护栏 */
export function createStoneBalustradeRun(
  points: PolylinePoint[],
  options: RunOptions = {},
): FurnitureRun {
  const kit = options.kit ?? buildStoneBalustradeKit();
  return createModuleRun(kit, points, options, 'stone-balustrade');
}

// ===========================================================================
// 6. 县城公交候车亭
// ===========================================================================

/** 公交候车亭（沿本地 X 方向约 4.4 m 长，候车面朝 +Z，背板在 -Z） */
export function buildBusShelterKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const frame: RGB = rgb(0x8e9599);
  const frameDark: RGB = rgb(0x5d6468);
  const stainless: RGB = rgb(0xb7bdc0);
  const roof: RGB = rgb(0x42647f);
  const roofShade: RGB = rgb(0x35516b);
  const soffit: RGB = rgb(0x8c99a3);
  const fascia: RGB = rgb(0xe4e8ea);
  const glass: RGB = rgb(0xa6c6d0);
  // Wave 12：候车亭亮色全部 clamp ≤ 245（避免 Slot 13 纯白命中）
  const glassShine: RGB = rgb(0xe1eef2);
  const signBlue: RGB = rgb(0x1a5aa6);
  const white: RGB = rgb(0xeef1f1);
  const wood: RGB = rgb(0x9e7f57);
  const woodAlt: RGB = rgb(0x8e7050);
  const accentYellow: RGB = rgb(0xf0c53a);
  const ledStrip: RGB = rgb(0xe8e4d2);

  // 四根不锈钢立柱 + 柱脚法兰
  for (const px of [-1.98, 1.98]) {
    for (const pz of [-0.66, 0.66]) {
      b.addBox(px, 1.225, pz, 0.09, 2.45, 0.09, stainless);
      b.addBox(px, 0.07, pz, 0.16, 0.14, 0.16, frameDark);
    }
  }

  // --- 切角顶棚：平顶 + 四周斜切坡面 + 四角倒角三角面 ---
  // 平顶
  b.addQuadFace(
    [-1.86, 2.66, 0.6],
    [1.86, 2.66, 0.6],
    [1.86, 2.66, -0.6],
    [-1.86, 2.66, -0.6],
    roof,
  );
  // 前后坡面
  b.addQuadFace(
    [1.86, 2.66, 0.6],
    [-1.86, 2.66, 0.6],
    [-1.78, 2.52, 0.95],
    [1.78, 2.52, 0.95],
    roof,
  );
  b.addQuadFace(
    [-1.86, 2.66, -0.6],
    [1.86, 2.66, -0.6],
    [1.78, 2.52, -0.95],
    [-1.78, 2.52, -0.95],
    roofShade,
  );
  // 左右坡面
  b.addQuadFace(
    [1.86, 2.66, -0.6],
    [1.86, 2.66, 0.6],
    [2.12, 2.52, 0.38],
    [2.12, 2.52, -0.38],
    roofShade,
  );
  b.addQuadFace(
    [-1.86, 2.66, 0.6],
    [-1.86, 2.66, -0.6],
    [-2.12, 2.52, -0.38],
    [-2.12, 2.52, 0.38],
    roofShade,
  );
  // 四角倒角三角面
  b.addTriFace([1.86, 2.66, 0.6], [1.78, 2.52, 0.95], [2.12, 2.52, 0.38], roof);
  b.addTriFace([-1.86, 2.66, 0.6], [-2.12, 2.52, 0.38], [-1.78, 2.52, 0.95], roof);
  b.addTriFace([1.86, 2.66, -0.6], [2.12, 2.52, -0.38], [1.78, 2.52, -0.95], roofShade);
  b.addTriFace([-1.86, 2.66, -0.6], [-1.78, 2.52, -0.95], [-2.12, 2.52, -0.38], roofShade);
  // 顶棚底面吊顶 + 内嵌灯带
  b.addQuadFace(
    [-1.86, 2.5, -0.6],
    [1.86, 2.5, -0.6],
    [1.86, 2.5, 0.6],
    [-1.86, 2.5, 0.6],
    soffit,
  );
  b.addBox(0, 2.472, 0, 2.8, 0.03, 0.14, ledStrip);
  // 白色檐口封边（四边 + 四角倒角）
  b.addBox(0, 2.47, 0.95, 3.56, 0.1, 0.07, fascia);
  b.addBox(0, 2.47, -0.95, 3.56, 0.1, 0.07, fascia);
  b.addBox(2.12, 2.47, 0, 0.07, 0.1, 0.76, fascia);
  b.addBox(-2.12, 2.47, 0, 0.07, 0.1, 0.76, fascia);
  b.addBox(1.95, 2.47, 0.665, 0.66, 0.1, 0.07, fascia, 0, 1.032, 0);
  b.addBox(-1.95, 2.47, 0.665, 0.66, 0.1, 0.07, fascia, 0, 2.11, 0);
  b.addBox(1.95, 2.47, -0.665, 0.66, 0.1, 0.07, fascia, 0, -1.032, 0);
  b.addBox(-1.95, 2.47, -0.665, 0.66, 0.1, 0.07, fascia, 0, -2.11, 0);
  // 顶棚下横梁
  b.addBox(0, 2.42, 0.66, 3.9, 0.07, 0.07, stainless);
  b.addBox(0, 2.42, -0.66, 3.9, 0.07, 0.07, stainless);

  // --- 背板：四樘浅青蓝夹胶玻璃 + 反光斜条 + 不锈钢横梁/竖梃 ---
  const bayCenters = [-1.485, -0.495, 0.495, 1.485];
  for (const cx of bayCenters) {
    b.addBox(cx, 1.27, -0.7, 0.9, 1.68, 0.035, glass);
    // 玻璃反光斜条（两条，面向候车人 +Z）
    const zf = -0.678;
    b.addQuadFace(
      [cx - 0.34, 0.66, zf],
      [cx - 0.2, 0.66, zf],
      [cx - 0.02, 1.92, zf],
      [cx - 0.16, 1.92, zf],
      glassShine,
    );
    b.addQuadFace(
      [cx - 0.12, 0.66, zf],
      [cx - 0.06, 0.66, zf],
      [cx + 0.12, 1.92, zf],
      [cx + 0.06, 1.92, zf],
      glassShine,
    );
  }
  // 踢脚板 + 下横梁 + 上横梁 + 竖梃
  b.addBox(0, 0.18, -0.69, 4.0, 0.26, 0.06, frameDark);
  b.addBox(0, 0.38, -0.67, 4.04, 0.08, 0.1, stainless);
  b.addBox(0, 2.14, -0.67, 4.04, 0.08, 0.1, stainless);
  for (const px of [-0.99, 0, 0.99]) {
    b.addBox(px, 1.27, -0.67, 0.055, 1.76, 0.09, stainless);
  }
  // 两侧挡风玻璃 + 边框
  for (const px of [-1.98, 1.98]) {
    b.addBox(px, 1.27, -0.25, 0.035, 1.66, 0.66, glass);
    b.addBox(px, 1.2, 0.08, 0.07, 2.3, 0.07, stainless);
    b.addBox(px, 2.12, -0.25, 0.07, 0.07, 0.72, stainless);
    b.addBox(px, 0.4, -0.25, 0.07, 0.07, 0.72, stainless);
  }

  // --- 顶部蓝底白字站名横楣 + 黄色线路标签 ---
  b.addBox(0, 2.3, -0.66, 3.86, 0.28, 0.07, signBlue);
  b.addBox(0.28, 2.3, -0.623, 2.5, 0.08, 0.012, white);
  b.addBox(-1.52, 2.3, -0.623, 0.34, 0.14, 0.012, accentYellow);

  // --- 背光线路图灯箱（贴图：“鱼台 1 路 · 孝贤广场 — 人民商场”） ---
  {
    const x0 = -0.74;
    const x1 = 0.74;
    const y0 = 1.38;
    const y1 = 2.12;
    const zf = -0.605;
    b.addQuadFace(
      [x0, y0, zf],
      [x1, y0, zf],
      [x1, y1, zf],
      [x0, y1, zf],
      white,
      [
        [BUS_BOARD_UV.u0, BUS_BOARD_UV.vBottom],
        [BUS_BOARD_UV.u1, BUS_BOARD_UV.vBottom],
        [BUS_BOARD_UV.u1, BUS_BOARD_UV.vTop],
        [BUS_BOARD_UV.u0, BUS_BOARD_UV.vTop],
      ],
    );
    // 不锈钢细边框
    b.addBox(0, 2.155, -0.58, 1.58, 0.055, 0.08, stainless);
    b.addBox(0, 1.345, -0.58, 1.58, 0.055, 0.08, stainless);
    b.addBox(-0.77, 1.75, -0.58, 0.055, 0.88, 0.08, stainless);
    b.addBox(0.77, 1.75, -0.58, 0.055, 0.88, 0.08, stainless);
    // 顶部小遮光檐
    b.addBox(0, 2.19, -0.555, 1.62, 0.03, 0.14, frameDark);
  }

  // --- 实木条板长椅 + 不锈钢骨架 ---
  for (let i = 0; i < 3; i++) {
    const sz = -0.46 + i * 0.13;
    b.addBox(0, 0.47, sz, 2.72, 0.04, 0.115, i % 2 === 0 ? wood : woodAlt);
  }
  b.addBox(0, 0.74, -0.6, 2.72, 0.1, 0.035, wood);
  b.addBox(0, 0.88, -0.6, 2.72, 0.1, 0.035, woodAlt);
  // 不锈钢座面横梁 / 靠背横梁 / 支腿与靠背立杆
  b.addBox(0, 0.425, -0.33, 2.6, 0.05, 0.05, stainless);
  b.addBox(0, 0.94, -0.585, 2.6, 0.045, 0.045, stainless);
  for (const px of [-1.15, 0, 1.15]) {
    b.addBox(px, 0.21, -0.33, 0.06, 0.42, 0.06, stainless);
    b.addBox(px, 0.7, -0.575, 0.05, 0.52, 0.05, stainless);
  }

  // --- 站牌立杆 + 线路牌 ---
  b.addBox(2.32, 1.22, 0.5, 0.07, 2.44, 0.07, stainless);
  b.addBox(2.32, 0.05, 0.5, 0.24, 0.1, 0.24, frameDark);
  b.addBox(2.32, 1.98, 0.5, 0.68, 0.94, 0.055, signBlue);
  b.addBox(2.32, 2.32, 0.532, 0.54, 0.1, 0.012, white);
  b.addBox(2.32, 2.12, 0.532, 0.5, 0.045, 0.012, white);
  b.addBox(2.32, 1.98, 0.532, 0.42, 0.04, 0.012, white);
  b.addBox(2.32, 1.84, 0.532, 0.46, 0.04, 0.012, white);
  b.addBox(2.32, 1.64, 0.532, 0.34, 0.14, 0.012, accentYellow);

  return {
    geometry: b.toGeometry(),
    material: getBusShelterMaterial(),
    triangles: b.triangles,
  };
}

/** 公交候车亭实例集（1 个 Draw Call） */
export function createBusShelterInstances(
  placements: FurniturePlacement[],
  options: { kit?: FurnitureKit; castShadow?: boolean } = {},
): InstancedFurniture {
  const kit = options.kit ?? buildBusShelterKit();
  return createFurnitureInstances(kit, placements, {
    name: 'bus-shelters',
    castShadow: options.castShadow,
  });
}

// ===========================================================================
// 7. 法桐树池 / 配电箱 / 双桶垃圾桶
// ===========================================================================

/** 法桐树池（1.5 m 方形石缘 + 深色种植土 + 铸铁箅子，本地原点为树池中心） */
export function buildTreePitKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const curbTop: RGB = rgb(0xc4c1b6);
  const curbSide: RGB = rgb(0x9d9a90);
  const soil: RGB = rgb(0x463c33);
  const grate: RGB = rgb(0x474d50);

  // 四边石缘（上下两块颜色表现顶面/侧面）
  for (const pz of [-0.68, 0.68]) {
    b.addBox(0, 0.05, pz, 1.5, 0.1, 0.14, curbSide);
    b.addBox(0, 0.103, pz, 1.44, 0.012, 0.1, curbTop);
  }
  for (const px of [-0.68, 0.68]) {
    b.addBox(px, 0.05, 0, 0.14, 0.1, 1.22, curbSide);
    b.addBox(px, 0.103, 0, 0.1, 0.012, 1.16, curbTop);
  }
  // 种植土
  b.addBox(0, 0.02, 0, 1.22, 0.04, 1.22, soil);
  // 铸铁箅子条
  for (let i = -2; i <= 2; i++) {
    b.addBox(i * 0.2, 0.048, 0, 0.036, 0.026, 1.2, grate);
  }

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

/** 街头配电箱（1.0 × 1.4 × 0.64 m 灰绿色箱体 + 混凝土基座 + 警示牌） */
export function buildDistributionBoxKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const concrete: RGB = rgb(0xa8a79f);
  const cabinet: RGB = rgb(0x7f8f86);
  const roof: RGB = rgb(0x5c6862);
  const seam: RGB = rgb(0x59635e);
  const warn: RGB = rgb(0xd8b42a);
  const white: RGB = rgb(0xe6e8e6);

  b.addBox(0, 0.09, 0, 1.0, 0.18, 0.64, concrete);
  b.addBox(0, 0.75, 0, 0.86, 1.14, 0.46, cabinet);
  b.addBox(0, 1.355, 0, 0.94, 0.07, 0.54, roof);
  // 门缝 + 把手
  b.addBox(0, 0.75, 0.233, 0.016, 0.96, 0.012, seam);
  b.addBox(-0.06, 0.78, 0.236, 0.045, 0.1, 0.02, seam);
  b.addBox(0.06, 0.78, 0.236, 0.045, 0.1, 0.02, seam);
  // 散热百叶
  b.addBox(0, 1.2, 0.236, 0.34, 0.035, 0.012, seam);
  b.addBox(0, 1.13, 0.236, 0.34, 0.035, 0.012, seam);
  // 高压警示牌
  b.addBox(0, 0.98, 0.238, 0.17, 0.2, 0.012, warn);
  b.addBox(0, 0.98, 0.245, 0.09, 0.03, 0.012, white);

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

/**
 * 县城双桶分类垃圾桶（Wave 12 2x 市政工艺）：
 * 蓝桶「可回收物」+ 深灰桶「其他垃圾」，共用钢制框架 / 顶部连梁 / 倾斜防雨翻盖 / 投口 / 分类标牌；
 * 象牙白 0xe6e8ea（max 234 ≤ 245，无纯白）。
 */
export function buildTrashBinKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const blue: RGB = rgb(0x2d66a7);
  const blueLight: RGB = rgb(0x4a86c8);
  const blueDark: RGB = rgb(0x1f4d82);
  const gray: RGB = rgb(0x4d5256);
  const grayLight: RGB = rgb(0x6d7378);
  const grayDark: RGB = rgb(0x35393d);
  const white: RGB = rgb(0xe6e8ea);
  const dark: RGB = rgb(0x26292c);
  const base: RGB = rgb(0x565b5f);
  const steel: RGB = rgb(0x3a3f43);

  // 底座 + 内凹踢脚 + 前置脚踏翻盖板
  b.addBox(0, 0.045, 0, 1.06, 0.09, 0.54, base);
  b.addBox(0, 0.115, 0, 0.96, 0.06, 0.44, steel);
  for (const px of [-0.245, 0.245]) {
    b.addBox(px, 0.125, 0.285, 0.24, 0.035, 0.06, dark);
  }

  // 中央隔柱 + 两侧立柱 + 顶部连梁与防雨顶檐
  b.addBox(0, 0.52, 0, 0.05, 0.86, 0.48, steel);
  b.addBox(-0.5, 0.52, 0, 0.045, 0.86, 0.46, steel);
  b.addBox(0.5, 0.52, 0, 0.045, 0.86, 0.46, steel);
  b.addBox(0, 0.965, 0, 1.06, 0.06, 0.5, steel);
  b.addBox(0, 1.0, 0, 1.08, 0.03, 0.54, grayDark);

  const bins: Array<{ cx: number; body: RGB; lid: RGB; dark: RGB; recycle: boolean }> = [
    { cx: -0.245, body: blue, lid: blueLight, dark: blueDark, recycle: true },
    { cx: 0.245, body: gray, lid: grayLight, dark: grayDark, recycle: false },
  ];
  for (const bin of bins) {
    // 桶身 + 前面内凹槽
    b.addBox(bin.cx, 0.5, 0, 0.42, 0.82, 0.44, bin.body);
    b.addBox(bin.cx, 0.5, 0.222, 0.34, 0.68, 0.012, bin.dark);
    b.addBox(bin.cx, 0.5, 0.228, 0.30, 0.64, 0.01, bin.body);
    // 倾斜防雨翻盖（向前下倾）+ 前沿 + 后铰链
    b.addBox(bin.cx, 0.925, 0.01, 0.44, 0.055, 0.48, bin.lid, -0.16, 0, 0);
    b.addBox(bin.cx, 0.885, 0.245, 0.4, 0.05, 0.05, bin.dark);
    b.addBox(bin.cx, 0.955, -0.225, 0.34, 0.045, 0.05, steel);
    // 投口（深色横槽）
    b.addBox(bin.cx, 0.795, 0.224, 0.28, 0.075, 0.02, dark);
    // 分类标牌：象牙白底板 + 顶部色条 + 分类图标 + 文字占位条
    b.addBox(bin.cx, 0.56, 0.232, 0.31, 0.36, 0.016, white);
    b.addBox(bin.cx, 0.715, 0.242, 0.31, 0.05, 0.012, bin.dark);
    if (bin.recycle) {
      // 可回收：三角循环图标（三枚色块）
      b.addBox(bin.cx - 0.055, 0.66, 0.244, 0.055, 0.055, 0.012, bin.dark);
      b.addBox(bin.cx + 0.055, 0.66, 0.244, 0.055, 0.055, 0.012, bin.dark);
      b.addBox(bin.cx, 0.58, 0.244, 0.055, 0.055, 0.012, bin.dark);
    } else {
      // 其他垃圾：双竖格图标
      b.addBox(bin.cx - 0.045, 0.62, 0.244, 0.05, 0.12, 0.012, bin.dark);
      b.addBox(bin.cx + 0.045, 0.62, 0.244, 0.05, 0.12, 0.012, bin.dark);
    }
    // 文字占位细条（“可回收物” / “其他垃圾” 字带）
    b.addBox(bin.cx, 0.505, 0.244, 0.22, 0.028, 0.012, bin.dark);
    b.addBox(bin.cx, 0.465, 0.244, 0.16, 0.022, 0.012, bin.dark);
    // 侧面提手 + 背板加强筋
    b.addBox(bin.cx - 0.225, 0.72, 0, 0.03, 0.12, 0.16, steel);
    b.addBox(bin.cx, 0.52, -0.225, 0.3, 0.1, 0.02, bin.dark);
  }

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

// ===========================================================================
// 8. 鱼台县城街头微改造小件（垃圾斗 / 快递柜 / 早点水果摊 / 花岗岩石球）
// ===========================================================================

/** 县城绿色铁皮垃圾斗（约 1.95 × 1.06 × 1.25 m，带斜盖、加强筋与钢制脚轮，正面朝 +Z） */
export function buildGreenDumpsterKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const green: RGB = rgb(0x2f5c3c);
  const greenDark: RGB = rgb(0x22452d);
  const greenLight: RGB = rgb(0x3d6b48);
  const greenRim: RGB = rgb(0x4a7a57);
  const interior: RGB = rgb(0x142419);
  const rust: RGB = rgb(0x6f4c33);
  const rustLight: RGB = rgb(0x86603f);
  const wheel: RGB = rgb(0x1f2224);
  const hub: RGB = rgb(0x83888c);
  const steel: RGB = rgb(0x34383b);
  const label: RGB = rgb(0xd9d5c2);

  // 四角钢制脚轮（带端盖的实心轮盘 + 银灰轮毂，轴沿 X）
  for (const wx of [-0.74, 0.74]) {
    for (const wz of [-0.36, 0.36]) {
      const tireGeom = new THREE.CylinderGeometry(0.09, 0.09, 0.07, 8, 1, false);
      _tmpEuler.set(0, 0, Math.PI / 2);
      _tmpQuat.setFromEuler(_tmpEuler);
      _tmpPos.set(wx, 0.09, wz);
      _tmpScale.set(1, 1, 1);
      _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
      b.add(tireGeom, _tmpMat, wheel);
      tireGeom.dispose();
      const hubGeom = new THREE.CylinderGeometry(0.032, 0.032, 0.084, 6, 1, false);
      _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
      b.add(hubGeom, _tmpMat, hub);
      hubGeom.dispose();
    }
  }
  // 前后轮轴
  for (const wz of [-0.36, 0.36]) {
    b.addTube(
      [new THREE.Vector3(-0.76, 0.09, wz), new THREE.Vector3(0.76, 0.09, wz)],
      [0.024, 0.024],
      4,
      steel,
    );
  }
  // 底盘框
  b.addBox(0, 0.22, 0, 1.74, 0.08, 0.78, greenDark);

  // 上宽下窄的梯形铁皮斗体（四侧斜板）
  const botY = 0.26;
  const topY = 1.08;
  const bx = 0.8;
  const bz = 0.38;
  const tx = 0.93;
  const tz = 0.48;
  b.addQuadFace([-bx, botY, bz], [bx, botY, bz], [tx, topY, tz], [-tx, topY, tz], green);
  b.addQuadFace([bx, botY, -bz], [-bx, botY, -bz], [-tx, topY, -tz], [tx, topY, -tz], green);
  b.addQuadFace([bx, botY, bz], [bx, botY, -bz], [tx, topY, -tz], [tx, topY, tz], greenLight);
  b.addQuadFace([-bx, botY, -bz], [-bx, botY, bz], [-tx, topY, tz], [-tx, topY, -tz], greenLight);

  // 顶部外翻加强边沿（四边环带）
  const rimY = topY + 0.04;
  const rimOuterX = tx + 0.025;
  const rimOuterZ = tz + 0.025;
  const rimInnerX = tx - 0.07;
  const rimInnerZ = tz - 0.07;
  b.addQuadFace(
    [-rimOuterX, rimY, rimOuterZ],
    [rimOuterX, rimY, rimOuterZ],
    [rimInnerX, rimY, rimInnerZ],
    [-rimInnerX, rimY, rimInnerZ],
    greenRim,
  );
  b.addQuadFace(
    [rimOuterX, rimY, -rimOuterZ],
    [-rimOuterX, rimY, -rimOuterZ],
    [-rimInnerX, rimY, -rimInnerZ],
    [rimInnerX, rimY, -rimInnerZ],
    greenRim,
  );
  b.addQuadFace(
    [rimOuterX, rimY, rimOuterZ],
    [rimOuterX, rimY, -rimOuterZ],
    [rimInnerX, rimY, -rimInnerZ],
    [rimInnerX, rimY, rimInnerZ],
    greenRim,
  );
  b.addQuadFace(
    [-rimOuterX, rimY, -rimOuterZ],
    [-rimOuterX, rimY, rimOuterZ],
    [-rimInnerX, rimY, rimInnerZ],
    [-rimInnerX, rimY, -rimInnerZ],
    greenRim,
  );
  // 斗内暗色底（从盖缝看进去是深色内腔）
  const floorY = 0.9;
  const fx = 0.68;
  const fz = 0.26;
  b.addQuadFace([-fx, floorY, fz], [fx, floorY, fz], [fx, floorY, -fz], [-fx, floorY, -fz], interior);

  // 斜盖（后缘铰接、前缘略微掀起）+ 盖面筋条 + 钢筋提手 + 后铰链
  const lidRx = -0.105;
  const lidCy = 1.19;
  const lidCz = 0.03;
  const lidY = (zLocal: number): number => lidCy + 0.105 * (zLocal - lidCz);
  b.addBox(0, lidCy, lidCz, 1.98, 0.075, 1.06, greenLight, lidRx, 0, 0);
  b.addBox(0, lidY(0.36) + 0.045, 0.36, 1.7, 0.045, 0.1, greenRim, lidRx, 0, 0);
  b.addBox(0, lidY(-0.3) + 0.045, -0.3, 1.78, 0.035, 0.1, greenDark, lidRx, 0, 0);
  b.addBox(0, lidY(0.45) + 0.075, 0.45, 0.5, 0.04, 0.05, steel, lidRx, 0, 0);
  for (const hx of [-0.62, 0.62]) {
    b.addTube(
      [new THREE.Vector3(hx - 0.1, 1.12, -0.49), new THREE.Vector3(hx + 0.1, 1.12, -0.49)],
      [0.032, 0.032],
      5,
      steel,
    );
  }

  // 竖向加强筋（前 / 后 3 道 + 侧 2 道）
  const midY = (botY + topY) / 2;
  const ribH = topY - botY - 0.04;
  const midZ = (bz + tz) / 2;
  const midX = (bx + tx) / 2;
  for (const rx of [-0.56, 0, 0.56]) {
    b.addBox(rx, midY, midZ + 0.028, 0.055, ribH, 0.035, greenDark, 0.12, 0, 0);
    b.addBox(rx, midY, -(midZ + 0.028), 0.055, ribH, 0.035, greenDark, -0.12, 0, 0);
  }
  for (const rz of [-0.14, 0.14]) {
    b.addBox(midX + 0.028, midY, rz, 0.035, ribH, 0.055, greenDark, 0, 0, -0.12);
    b.addBox(-(midX + 0.028), midY, rz, 0.035, ribH, 0.055, greenDark, 0, 0, 0.12);
  }

  // 锈迹与褪色喷涂标牌
  b.addBox(-0.48, 0.48, 0.447, 0.14, 0.36, 0.014, rust, 0.12, 0, 0);
  b.addBox(0.36, 0.4, 0.437, 0.1, 0.26, 0.014, rustLight, 0.12, 0, 0);
  b.addBox(-0.12, 0.44, -0.443, 0.16, 0.3, 0.014, rust, -0.12, 0, 0);
  b.addBox(-0.34, 0.86, 0.468, 0.42, 0.18, 0.014, label, 0.12, 0, 0);
  b.addBox(-0.34, 0.86, 0.477, 0.28, 0.05, 0.012, greenDark, 0.12, 0, 0);

  // 底部叉车插槽
  for (const sx of [-0.42, 0.42]) {
    b.addBox(sx, 0.3, 0.42, 0.14, 0.08, 0.06, steel);
  }

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

/** 亮黄 / 灰色智能快递柜（2.3 × 0.54 × 2.15 m，带雨棚、4×4 柜门、触屏终端；正面朝 +Z） */
export function buildCourierLockerKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const yellow: RGB = rgb(0xf2b705);
  const yellowShade: RGB = rgb(0xd39a00);
  const yellowLight: RGB = rgb(0xffd23f);
  const grayBody: RGB = rgb(0x9aa0a4);
  const grayLight: RGB = rgb(0xc6cbce);
  const grayDark: RGB = rgb(0x5b6166);
  const charcoal: RGB = rgb(0x2c3135);
  const white: RGB = rgb(0xf3f5f5);
  const screen: RGB = rgb(0x132231);
  const cyan: RGB = rgb(0x5fd8ff);
  const orange: RGB = rgb(0xf0821e);

  const W = 2.3;
  const D = 0.54;
  const cabBottom = 0.12;
  const cabTop = 1.78;
  const cabH = cabTop - cabBottom;
  const cabCY = (cabTop + cabBottom) / 2;

  // 钢底座 + 主柜体 + 亮黄侧板 + 顶盖
  b.addBox(0, 0.06, 0, W + 0.06, 0.12, D + 0.06, grayDark);
  b.addBox(0, cabCY, 0, W - 0.06, cabH, D - 0.04, grayBody);
  for (const sx of [-1, 1]) {
    b.addBox(sx * (W / 2 - 0.02), cabCY, 0, 0.05, cabH, D, yellow);
  }
  b.addBox(0, cabTop + 0.02, 0, W + 0.04, 0.08, D + 0.02, yellowShade);

  // 顶部黄色招牌横箱 + 深灰收边
  b.addBox(0, 1.95, 0.02, W, 0.34, D + 0.02, yellow);
  b.addBox(0, 2.13, 0.02, W + 0.06, 0.05, D + 0.06, charcoal);
  b.addBox(0, 1.77, 0.03, W + 0.02, 0.04, D + 0.04, charcoal);
  const frontZ = D / 2 + 0.03;
  // 招牌正面：白色 logo 块 + 橙色图形 + 文字条
  b.addBox(-0.58, 1.95, frontZ, 0.86, 0.22, 0.02, white);
  b.addBox(-0.88, 1.95, frontZ + 0.012, 0.18, 0.18, 0.012, orange);
  b.addBox(-0.52, 1.98, frontZ + 0.012, 0.48, 0.055, 0.012, charcoal);
  b.addBox(-0.58, 1.9, frontZ + 0.012, 0.34, 0.035, 0.012, grayDark);
  b.addBox(0.52, 1.96, frontZ, 0.4, 0.075, 0.02, charcoal);
  b.addBox(0.84, 1.88, frontZ, 0.14, 0.075, 0.02, white);
  b.addBox(0.3, 1.88, frontZ, 0.2, 0.06, 0.02, yellowLight);

  // 正面柜门区：炭灰底板 + 4×4 柜门（右列留给触屏终端）
  b.addBox(-0.23, 0.97, 0.258, 1.66, 1.54, 0.03, charcoal);
  const doorZ = 0.276;
  for (let r = 0; r < 4; r++) {
    const cy = 0.22 + 0.375 * (r + 0.5);
    for (let c = 0; c < 4; c++) {
      const cx = -1.04 + 0.405 * (c + 0.5);
      const doorColor = (r + c) % 2 === 0 ? grayLight : grayBody;
      const hw = 0.1875;
      const hh = 0.1725;
      b.addQuadFace(
        [cx - hw, cy - hh, doorZ],
        [cx + hw, cy - hh, doorZ],
        [cx + hw, cy + hh, doorZ],
        [cx - hw, cy + hh, doorZ],
        doorColor,
      );
      // 门把手 + 门号小贴条
      b.addQuadFace(
        [cx + 0.115, cy - 0.05, doorZ + 0.004],
        [cx + 0.145, cy - 0.05, doorZ + 0.004],
        [cx + 0.145, cy + 0.05, doorZ + 0.004],
        [cx + 0.115, cy + 0.05, doorZ + 0.004],
        charcoal,
      );
      b.addQuadFace(
        [cx - 0.13, cy + hh - 0.075, doorZ + 0.004],
        [cx - 0.03, cy + hh - 0.075, doorZ + 0.004],
        [cx - 0.03, cy + hh - 0.045, doorZ + 0.004],
        [cx - 0.13, cy + hh - 0.045, doorZ + 0.004],
        (r + c) % 5 === 0 ? yellowShade : grayDark,
      );
    }
  }

  // 右列触屏终端 + 扫码区 + 取件下仓门
  b.addBox(0.86, 1.0, 0.265, 0.4, 1.5, 0.03, charcoal);
  const screenZ = 0.283;
  b.addQuadFace(
    [0.69, 1.16, screenZ],
    [1.03, 1.16, screenZ],
    [1.03, 1.56, screenZ],
    [0.69, 1.56, screenZ],
    screen,
  );
  b.addQuadFace([0.7, 1.49, screenZ + 0.003], [1.02, 1.49, screenZ + 0.003], [1.02, 1.55, screenZ + 0.003], [0.7, 1.55, screenZ + 0.003], cyan);
  b.addQuadFace([0.73, 1.42, screenZ + 0.003], [0.99, 1.42, screenZ + 0.003], [0.99, 1.45, screenZ + 0.003], [0.73, 1.45, screenZ + 0.003], white);
  b.addQuadFace([0.73, 1.35, screenZ + 0.003], [0.95, 1.35, screenZ + 0.003], [0.95, 1.38, screenZ + 0.003], [0.73, 1.38, screenZ + 0.003], white);
  b.addQuadFace([0.73, 1.28, screenZ + 0.003], [0.9, 1.28, screenZ + 0.003], [0.9, 1.31, screenZ + 0.003], [0.73, 1.31, screenZ + 0.003], white);
  b.addQuadFace([0.73, 1.2, screenZ + 0.003], [0.87, 1.2, screenZ + 0.003], [0.87, 1.24, screenZ + 0.003], [0.73, 1.24, screenZ + 0.003], orange);
  // 密码键盘 + 扫码窗
  b.addBox(0.86, 1.02, 0.3, 0.3, 0.14, 0.04, grayDark);
  for (let kr = 0; kr < 3; kr++) {
    for (let kc = 0; kc < 3; kc++) {
      b.addQuadFace(
        [0.745 + kc * 0.08, 0.965 + kr * 0.04, 0.322],
        [0.795 + kc * 0.08, 0.965 + kr * 0.04, 0.322],
        [0.795 + kc * 0.08, 1.0 + kr * 0.04, 0.322],
        [0.745 + kc * 0.08, 1.0 + kr * 0.04, 0.322],
        kr === 2 && kc === 2 ? yellowLight : grayLight,
      );
    }
  }
  b.addBox(0.86, 0.86, 0.3, 0.26, 0.1, 0.035, grayDark);
  b.addQuadFace([0.75, 0.84, 0.32], [0.97, 0.84, 0.32], [0.97, 0.88, 0.32], [0.75, 0.88, 0.32], cyan);
  // 取件下仓门
  b.addQuadFace([0.69, 0.28, doorZ], [1.03, 0.28, doorZ], [1.03, 0.78, doorZ], [0.69, 0.78, doorZ], grayLight);
  b.addQuadFace([0.72, 0.5, doorZ + 0.004], [1.0, 0.5, doorZ + 0.004], [1.0, 0.54, doorZ + 0.004], [0.72, 0.54, doorZ + 0.004], charcoal);
  b.addQuadFace([0.86, 0.34, doorZ + 0.004], [0.98, 0.34, doorZ + 0.004], [0.98, 0.42, doorZ + 0.004], [0.86, 0.42, doorZ + 0.004], orange);

  // 顶部小雨棚 + 深色前沿
  b.addBox(0, 2.21, 0.08, W + 0.16, 0.055, D + 0.24, yellowShade, -0.07, 0, 0);
  b.addBox(0, 2.16, 0.35, W + 0.16, 0.05, 0.04, charcoal);

  // 左侧散热百叶
  for (let v = 0; v < 3; v++) {
    b.addBox(-(W / 2 - 0.008), 1.32 + v * 0.1, 0.04, 0.02, 0.045, 0.26, charcoal);
  }

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

/** 县城路边三轮早点 / 红蓝大遮阳伞水果摊（约 2.4 × 0.9 × 2.75 m，正面朝 +Z） */
export function buildVendorStallKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  const cartBlue: RGB = rgb(0x3a6c9e);
  const cartBlueDark: RGB = rgb(0x2c567f);
  const cartBlueLight: RGB = rgb(0x4c7fae);
  const steel: RGB = rgb(0x9aa0a3);
  const steelDark: RGB = rgb(0x3a3e41);
  const wheelDark: RGB = rgb(0x222528);
  const wheelHub: RGB = rgb(0x8b9094);
  const woodCounter: RGB = rgb(0x9d7d54);
  const woodCrate: RGB = rgb(0xb58c5b);
  const woodCrateDark: RGB = rgb(0x8a673f);
  const redCrate: RGB = rgb(0xc53b31);
  const crateInner: RGB = rgb(0x3c2a1c);
  const orange: RGB = rgb(0xf08a1c);
  const orangeLight: RGB = rgb(0xf7a233);
  const apple: RGB = rgb(0xc12723);
  const appleLight: RGB = rgb(0xd83a30);
  const melon: RGB = rgb(0x3f7a35);
  const melonLight: RGB = rgb(0x8fbb5a);
  const umbrellaRed: RGB = rgb(0xd6392c);
  const umbrellaRedDark: RGB = rgb(0xa62b23);
  const umbrellaBlue: RGB = rgb(0x2f5ea8);
  const umbrellaBlueDark: RGB = rgb(0x224a84);
  const poleWhite: RGB = rgb(0xd8d6ce);
  const clothRed: RGB = rgb(0xbc3a30);
  const white: RGB = rgb(0xeeeeea);
  const potSilver: RGB = rgb(0xb9bfc2);
  const stoolRed: RGB = rgb(0xb0392e);
  const bucketBlue: RGB = rgb(0x3a79b5);

  // 三轮车后轮（两只）+ 前轮（一只）：带端盖的实心轮盘 + 银灰轮毂（轴沿 Z）
  const addWheel = (x: number, y: number, z: number, radius: number, width: number): void => {
    const tireGeom = new THREE.CylinderGeometry(radius, radius, width, 10, 1, false);
    _tmpEuler.set(Math.PI / 2, 0, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(x, y, z);
    _tmpScale.set(1, 1, 1);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    b.add(tireGeom, _tmpMat, wheelDark);
    tireGeom.dispose();
    const hubGeom = new THREE.CylinderGeometry(radius * 0.34, radius * 0.34, width + 0.014, 6, 1, false);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    b.add(hubGeom, _tmpMat, wheelHub);
    hubGeom.dispose();
  };
  addWheel(-0.55, 0.28, -0.5, 0.27, 0.075);
  addWheel(-0.55, 0.28, 0.5, 0.27, 0.075);
  addWheel(0.95, 0.27, 0, 0.25, 0.07);
  // 前叉 + 车把
  b.addTube(
    [new THREE.Vector3(0.95, 0.27, 0), new THREE.Vector3(0.92, 0.72, 0), new THREE.Vector3(0.86, 1.08, 0)],
    [0.035, 0.035, 0.03],
    5,
    steelDark,
  );
  b.addTube(
    [new THREE.Vector3(0.86, 1.08, -0.26), new THREE.Vector3(0.86, 1.08, 0.26)],
    [0.024, 0.024],
    5,
    steel,
  );
  for (const gz of [-0.24, 0.24]) {
    b.addTube(
      [new THREE.Vector3(0.86, 1.08, gz - 0.05), new THREE.Vector3(0.86, 1.08, gz + 0.05)],
      [0.034, 0.034],
      5,
      wheelDark,
    );
  }
  // 底盘 + 车厢
  b.addBox(-0.08, 0.5, 0, 1.6, 0.14, 0.62, steelDark);
  b.addBox(-0.08, 0.8, 0, 1.84, 0.56, 0.76, cartBlue);
  b.addBox(-0.08, 1.06, 0.385, 1.84, 0.06, 0.03, cartBlueLight);
  // 车厢侧面红色招牌布 + 白字条
  b.addBox(-0.08, 0.86, 0.388, 1.78, 0.34, 0.025, clothRed);
  b.addBox(-0.32, 0.9, 0.405, 0.62, 0.075, 0.012, white);
  b.addBox(0.36, 0.88, 0.405, 0.34, 0.06, 0.012, white);
  b.addBox(0.36, 0.82, 0.405, 0.2, 0.045, 0.012, clothRed);

  // 木质台面
  b.addBox(-0.04, 1.12, 0.02, 2.02, 0.06, 0.92, woodCounter);

  // --- 台面水果筐 ---
  const counterTop = 1.15;
  interface CrateSpec {
    cx: number;
    cz: number;
    w: number;
    d: number;
    crateColor: RGB;
    innerColor: RGB;
    rimColor: RGB;
  }
  const crates: CrateSpec[] = [
    { cx: -0.7, cz: 0.08, w: 0.5, d: 0.36, crateColor: woodCrate, innerColor: crateInner, rimColor: woodCrateDark },
    { cx: -0.16, cz: 0.1, w: 0.5, d: 0.36, crateColor: redCrate, innerColor: crateInner, rimColor: rgb(0x9c2c25) },
    { cx: 0.38, cz: 0.04, w: 0.46, d: 0.4, crateColor: woodCrate, innerColor: crateInner, rimColor: woodCrateDark },
  ];
  for (const c of crates) {
    const cy = counterTop + 0.08;
    b.addBox(c.cx, cy, c.cz, c.w, 0.16, c.d, c.crateColor);
    // 筐内暗底
    const topY = cy + 0.081;
    b.addQuadFace(
      [c.cx - c.w / 2 + 0.03, topY, c.cz + c.d / 2 - 0.03],
      [c.cx + c.w / 2 - 0.03, topY, c.cz + c.d / 2 - 0.03],
      [c.cx + c.w / 2 - 0.03, topY, c.cz - c.d / 2 + 0.03],
      [c.cx - c.w / 2 + 0.03, topY, c.cz - c.d / 2 + 0.03],
      c.innerColor,
    );
    // 前后筐沿
    b.addBox(c.cx, topY, c.cz + c.d / 2 - 0.015, c.w, 0.045, 0.03, c.rimColor);
    b.addBox(c.cx, topY, c.cz - c.d / 2 + 0.015, c.w, 0.045, 0.03, c.rimColor);
  }

  // 水果堆（低面数二十面体）
  const fruit = new THREE.IcosahedronGeometry(1, 0);
  const addFruit = (
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    color: RGB,
    ry = 0,
  ): void => {
    _tmpEuler.set(0, ry, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(x, y, z);
    _tmpScale.set(sx, sy, sz);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    b.add(fruit, _tmpMat, color);
  };
  // 橘子（5 个）
  const orangeSpots: Array<[number, number, number, RGB]> = [
    [-0.84, 1.36, 0.0, orange],
    [-0.67, 1.37, 0.03, orangeLight],
    [-0.52, 1.36, 0.0, orange],
    [-0.75, 1.38, 0.17, orangeLight],
    [-0.6, 1.38, 0.16, orange],
    [-0.67, 1.44, 0.09, orange],
  ];
  for (const [ox, oy, oz, col] of orangeSpots) addFruit(ox, oy, oz, 0.075, 0.07, 0.075, col, ox * 7);
  // 苹果（5 个）
  const appleSpots: Array<[number, number, number, RGB]> = [
    [-0.3, 1.36, 0.02, apple],
    [-0.13, 1.37, 0.04, appleLight],
    [0.02, 1.36, 0.01, apple],
    [-0.21, 1.38, 0.18, apple],
    [-0.06, 1.43, 0.09, appleLight],
  ];
  for (const [ax, ay, az, col] of appleSpots) addFruit(ax, ay, az, 0.068, 0.065, 0.068, col, ax * 9);
  // 西瓜（2 个长椭圆 + 1 个浅绿小瓜）
  addFruit(0.27, 1.38, 0.05, 0.17, 0.125, 0.125, melon, 0.15);
  addFruit(0.47, 1.38, 0.02, 0.16, 0.12, 0.12, melon, -0.2);
  addFruit(0.37, 1.47, 0.08, 0.095, 0.085, 0.095, melonLight, 0.5);
  fruit.dispose();

  // 早餐保温锅（带盖实心圆柱）+ 一摞碗（台面右侧）
  {
    const potGeom = new THREE.CylinderGeometry(0.17, 0.17, 0.28, 8, 1, false);
    _tmpMat.makeTranslation(0.86, counterTop + 0.14, -0.16);
    b.add(potGeom, _tmpMat, potSilver);
    potGeom.dispose();
    const lidGeom = new THREE.CylinderGeometry(0.14, 0.175, 0.06, 8, 1, false);
    _tmpMat.makeTranslation(0.86, counterTop + 0.31, -0.16);
    b.add(lidGeom, _tmpMat, steel);
    lidGeom.dispose();
  }
  b.addBox(0.86, counterTop + 0.365, -0.16, 0.07, 0.05, 0.07, steelDark);
  b.addBox(0.86, counterTop + 0.03, 0.2, 0.2, 0.06, 0.2, white);
  b.addBox(0.86, counterTop + 0.085, 0.2, 0.17, 0.05, 0.17, white);

  // --- 红蓝大遮阳伞（轻微倾斜八角伞面 + 内衬 + 垂边） ---
  const px = 0.02;
  const pz = -0.3;
  b.addTube(
    [new THREE.Vector3(px, 1.1, pz), new THREE.Vector3(px, 2.66, pz)],
    [0.032, 0.032],
    5,
    poleWhite,
  );
  b.addBox(px, 1.15, pz, 0.18, 0.12, 0.18, steelDark);
  const R = 1.32;
  const rimPts: Array<[number, number, number]> = [];
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2 + Math.PI / 8;
    const rx = px + Math.cos(a) * R;
    const rz = pz + Math.sin(a) * R;
    const ry = 2.36 + 0.1 * (rx - px) - 0.05 * (rz - pz);
    rimPts.push([rx, ry, rz]);
  }
  const apex: [number, number, number] = [px, 2.72, pz];
  const apexLow: [number, number, number] = [px, 2.695, pz];
  for (let k = 0; k < 8; k++) {
    const p0 = rimPts[k];
    const p1 = rimPts[(k + 1) % 8];
    const topColor = k % 2 === 0 ? umbrellaRed : umbrellaBlue;
    const underColor = k % 2 === 0 ? umbrellaRedDark : umbrellaBlueDark;
    // 伞面（朝上）
    b.addTriFace(apex, p1, p0, topColor);
    // 伞底内衬（朝下）
    const q0: [number, number, number] = [p0[0], p0[1] - 0.028, p0[2]];
    const q1: [number, number, number] = [p1[0], p1[1] - 0.028, p1[2]];
    b.addTriFace(apexLow, q0, q1, underColor);
    // 下垂遮阳边（facing outward）
    const v0: [number, number, number] = [p0[0], p0[1] - 0.15, p0[2]];
    const v1: [number, number, number] = [p1[0], p1[1] - 0.15, p1[2]];
    b.addQuadFace(p0, p1, v1, v0, underColor);
  }
  coneAt(b, px, 2.72, pz, 0.045, 0.16, 5, poleWhite, true);

  // 折叠小马扎（摊边）
  b.addBox(0.84, 0.42, 0.82, 0.34, 0.045, 0.28, stoolRed);
  for (const sx of [-0.13, 0.13]) {
    for (const sz of [-0.1, 0.1]) {
      b.addBox(0.84 + sx, 0.21, 0.82 + sz, 0.03, 0.42, 0.03, steelDark);
    }
  }
  b.addBox(0.84, 0.2, 0.82, 0.28, 0.025, 0.025, steelDark);

  // 地面塑料水桶（带上下端的实心桶 + 深色水面）
  {
    const bucketGeom = new THREE.CylinderGeometry(0.145, 0.12, 0.3, 8, 1, false);
    _tmpMat.makeTranslation(-0.94, 0.15, 0.62);
    b.add(bucketGeom, _tmpMat, bucketBlue);
    bucketGeom.dispose();
    const waterGeom = new THREE.CircleGeometry(0.128, 8);
    _tmpEuler.set(-Math.PI / 2, 0, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(-0.94, 0.302, 0.62);
    _tmpScale.set(1, 1, 1);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    b.add(waterGeom, _tmpMat, rgb(0x285a8a));
    waterGeom.dispose();
  }

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

function hash3(x: number, y: number, z: number): number {
  const s = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return s - Math.floor(s);
}

/** 抛光花岗岩挡车石球（球径约 0.58 m，总高约 0.77 m，方形石基座 + 八角石托座 + 麻点光泽球体） */
export function buildStoneBollardKit(): FurnitureKit {
  const b = new FurnitureBuilder();
  // 风化石材色调：较原先偏白的高光色更沉、更接近户外花岗岩（避免读成“白球”）
  const graniteDark: RGB = rgb(0x63625c);
  const graniteBase: RGB = rgb(0x807e77);
  const graniteMid: RGB = rgb(0x929089);
  const graniteLight: RGB = rgb(0xa8a69d);

  // 方形石基座 + 二阶层台 + 八角石托座
  b.addBox(0, 0.045, 0, 0.64, 0.09, 0.64, graniteDark);
  b.addBox(0, 0.105, 0, 0.52, 0.04, 0.52, graniteBase);
  // Wave 11：基座倒角压边（45° 八边石环，压住方形基座与托座交接）
  b.addBox(0, 0.142, 0, 0.44, 0.032, 0.44, graniteMid, 0, Math.PI / 4, 0);
  const pedestal = new THREE.CylinderGeometry(0.215, 0.27, 0.16, 8, 1);
  _tmpMat.makeTranslation(0, 0.205, 0);
  b.add(pedestal, _tmpMat, graniteBase);
  pedestal.dispose();

  // 花岗岩石球顶点色：上下明暗渐变 + 细密麻点 + 花岗岩晶粒（浅长石 / 深云母）+
  // 赤道浅刻腰线 + 底部贴地污渍；压掉原先近白的顶部高光，读作雕琢的户外石球
  const sphere = new THREE.SphereGeometry(0.29, 16, 10);
  const centerY = 0.48;
  _tmpMat.makeTranslation(0, centerY, 0);
  b.addColored(sphere, _tmpMat, (lx, ly, lz) => {
    const t = clamp((ly + 0.29) / 0.58, 0, 1);
    const sm = t * t * (3 - 2 * t);
    const speck = (hash3(lx * 31.7, ly * 27.3, lz * 29.1) - 0.5) * 0.16;
    const crystal = hash3(lx * 71.3 + 3.1, ly * 63.7 - 1.7, lz * 69.1 + 5.3);
    const grain = crystal > 0.87 ? 0.1 : crystal < 0.13 ? -0.12 : 0;
    const groove = 1 - 0.16 * Math.exp(-Math.pow(ly / 0.035, 2));
    const dirt = 0.78 + 0.22 * clamp(t / 0.42, 0, 1);
    const sheen = Math.pow(t, 2.2) * 0.035;
    const tone = groove * dirt;
    const add = speck + grain;
    const r = clamp((graniteBase[0] + (graniteLight[0] - graniteBase[0]) * sm + add + sheen) * tone, 0, 1);
    const g = clamp((graniteBase[1] + (graniteLight[1] - graniteBase[1]) * sm + add * 0.97 + sheen) * tone, 0, 1);
    const bl = clamp((graniteBase[2] + (graniteLight[2] - graniteBase[2]) * sm + add * 0.92 + sheen) * tone, 0, 1);
    return [r, g, bl];
  });
  sphere.dispose();

  // 托座顶面与球体衔接处加一圈深色石缝（增强球体嵌入感）
  b.addBox(0, 0.288, 0, 0.4, 0.016, 0.4, graniteMid);

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

/** 绿色铁皮垃圾斗实例集（1 个 Draw Call） */
export function createGreenDumpsters(
  transforms: FurniturePlacement[],
  options: FurnitureInstancesOptions = {},
): InstancedFurniture {
  const kit = options.kit ?? buildGreenDumpsterKit();
  return createFurnitureInstances(kit, transforms, {
    name: options.name ?? 'green-dumpsters',
    castShadow: options.castShadow,
    receiveShadow: options.receiveShadow,
  });
}

/** 智能快递柜实例集（1 个 Draw Call） */
export function createCourierLockers(
  transforms: FurniturePlacement[],
  options: FurnitureInstancesOptions = {},
): InstancedFurniture {
  const kit = options.kit ?? buildCourierLockerKit();
  return createFurnitureInstances(kit, transforms, {
    name: options.name ?? 'courier-lockers',
    castShadow: options.castShadow,
    receiveShadow: options.receiveShadow,
  });
}

/** 路边早点 / 水果摊实例集（1 个 Draw Call） */
export function createVendorStalls(
  transforms: FurniturePlacement[],
  options: FurnitureInstancesOptions = {},
): InstancedFurniture {
  const kit = options.kit ?? buildVendorStallKit();
  return createFurnitureInstances(kit, transforms, {
    name: options.name ?? 'vendor-stalls',
    castShadow: options.castShadow,
    receiveShadow: options.receiveShadow,
  });
}

/** 花岗岩挡车石球实例集（1 个 Draw Call） */
export function createStoneBollards(
  transforms: FurniturePlacement[],
  options: FurnitureInstancesOptions = {},
): InstancedFurniture {
  const kit = options.kit ?? buildStoneBollardKit();
  return createFurnitureInstances(kit, transforms, {
    name: options.name ?? 'stone-bollards',
    castShadow: options.castShadow,
    receiveShadow: options.receiveShadow,
  });
}

// ===========================================================================
// 9. 架空电线杆与下垂电缆（水泥杆 + 钢横担瓷瓶 + 悬链线暗色电缆）
// ===========================================================================

export const UTILITY_POLE_HEIGHT = 9.5;
export const UTILITY_POLE_MAX_SPAN = 30;

export interface OverheadUtilityOptions {
  /** 电杆总高（米），默认 9.5 */
  poleHeight?: number;
  /** 相邻电杆最大档距（米），超过自动在折线段内补杆，默认 30 */
  maxSpan?: number;
  /** 每档并行电缆数（2–4），默认 3 */
  cablesPerSpan?: number;
  /** 悬链线垂度范围（米），默认 [0.42, 0.78] */
  sagRange?: [number, number];
  /** 每隔 N 根电杆生成一组跨街入户引下线，0 关闭，默认 4 */
  dropEvery?: number;
  /** 跨街引下线长度范围（米），默认 [6, 10] */
  dropLengthRange?: [number, number];
  /** 电缆截面直径（米），默认 0.04（三棱柱截面，抗远距离闪烁） */
  cableThickness?: number;
  /** 确定性随机种子（垂度 / 引下线 / 摆动） */
  seed?: number;
  /** 电杆与电缆整体基准高度（米），默认 0 */
  y?: number;
  castShadow?: boolean;
  receiveShadow?: boolean;
  name?: string;
}

export interface OverheadUtilityLineSystem {
  group: THREE.Group;
  poleMesh: THREE.InstancedMesh | null;
  wireMesh: THREE.Mesh | null;
  poleCount: number;
  spanCount: number;
  /** 主电缆 + 跨街引下线总根数 */
  cableCount: number;
  dropCount: number;
  stats: {
    poles: number;
    spans: number;
    cables: number;
    drops: number;
    trianglesPoles: number;
    trianglesWires: number;
    drawCalls: number;
  };
  dispose(): void;
}

/** 水泥电线杆套件（默认 9.5 m：6 边收分杆身 + 双钢横担 + 斜撑 + 陶瓷绝缘子 + 脚钉） */
export function buildUtilityPoleKit(poleHeight: number = UTILITY_POLE_HEIGHT): FurnitureKit {
  const b = new FurnitureBuilder();
  const concrete: RGB = rgb(0x9b9c96);
  const concreteDark: RGB = rgb(0x7c7d77);
  const concreteLight: RGB = rgb(0xb4b5ad);
  const steel: RGB = rgb(0x4b5054);
  const steelDark: RGB = rgb(0x34383b);
  const ceramic: RGB = rgb(0xd9dad2);
  const stencil: RGB = rgb(0xc9c4b2);
  const fadedRed: RGB = rgb(0x9c5a48);
  // Wave 12：灰钢配电箱 / 杆上变压器 / 黄黑警示环配色（全部 ≤ 235）
  const boxGrey: RGB = rgb(0x7d868a);
  const boxGreyDark: RGB = rgb(0x5b6468);
  const boxPanel: RGB = rgb(0x929b9e);
  const warningYellow: RGB = rgb(0xd6b23c);
  const warningBlack: RGB = rgb(0x24272a);
  const transformerGrey: RGB = rgb(0x8a9295);
  const transformerFin: RGB = rgb(0x727a7e);
  const conduitGrey: RGB = rgb(0x474d51);

  const h = Math.max(6, poleHeight);
  // 细口径混凝土杆身（底 Ø 0.21 m → 顶 Ø 0.10 m，较原先 Ø 0.33 m 收细约 38%），
  // 接近真实 9.5 m 城镇混凝土 / 钢质电杆比例，避免在老城街巷前景形成粗大立柱
  const rBase = 0.105;
  const rMid = 0.084;
  const rUpper = 0.066;
  const rTop = 0.048;
  // 低矮小基座 + 柱脚收口（原 0.5 × 0.32 m 大方墩 → 0.28 × 0.12 m，占地减少约 68%）
  b.addBox(0, 0.06, 0, 0.28, 0.12, 0.28, concreteDark);
  b.addBox(0, 0.145, 0, 0.2, 0.05, 0.2, concrete);
  b.addTube(
    [
      new THREE.Vector3(0, 0.15, 0),
      new THREE.Vector3(0, h * 0.45, 0),
      new THREE.Vector3(0, h * 0.82, 0),
      new THREE.Vector3(0, h, 0),
    ],
    [rBase, rMid, rUpper, rTop],
    6,
    concrete,
  );
  // 杆身褪色喷涂 / 红漆残迹（贴合收细后的杆径）
  b.addBox(0, h * 0.36, 0.085, 0.16, 0.36, 0.016, stencil);
  b.addBox(0, 2.1, 0.09, 0.16, 0.1, 0.016, fadedRed);
  // 杆顶封帽
  coneAt(b, 0, h - 0.05, 0, 0.056, 0.14, 6, concreteLight, true);

  // 上下两道钢横担（本地 X 方向横跨道路；长度 1.9 / 1.5 → 1.42 / 1.08 m，截面 0.09 → 0.055 m）
  const armY1 = h - 0.72;
  const armY2 = h - 1.24;
  b.addBox(0, armY1, 0, 1.42, 0.055, 0.055, steel);
  b.addBox(0, armY2, 0, 1.08, 0.05, 0.05, steel);
  // 横担斜撑（扁钢，两端分别抵住杆身与横担）
  for (const side of [-1, 1] as const) {
    b.addBox(side * 0.22, armY1 + 0.2, 0, 0.032, 0.54, 0.032, steelDark, 0, 0, side * 0.6);
    b.addBox(side * 0.195, armY2 + 0.17, 0, 0.028, 0.46, 0.028, steelDark, 0, 0, side * 0.62);
  }
  // 横担抱箍（贴合收细后的杆身）
  b.addBox(0, armY1, 0, 0.16, 0.17, 0.16, steelDark);
  b.addBox(0, armY2, 0, 0.145, 0.15, 0.145, steelDark);
  // 陶瓷绝缘子（上担 4 只 + 下担 3 只，间距随横担收窄，细颈比例）
  const insulators: Array<[number, number]> = [
    [-0.58, armY1],
    [-0.2, armY1],
    [0.2, armY1],
    [0.58, armY1],
    [-0.4, armY2],
    [0, armY2],
    [0.4, armY2],
  ];
  for (const [ix, iy] of insulators) {
    b.addTube(
      [new THREE.Vector3(ix, iy + 0.03, 0), new THREE.Vector3(ix, iy + 0.25, 0)],
      [0.036, 0.024],
      4,
      ceramic,
    );
  }
  // 杆身检修脚钉（贴合细杆）
  for (let k = 0; k < 4; k++) {
    b.addBox(0.075, 2.4 + k * 1.15, 0, 0.085, 0.022, 0.022, steelDark);
  }

  // --- Wave 12：近地黄黑警示环（5 道贴合锥形杆身）+ 杆挂灰钢配电箱 + 杆上变压器 ---
  for (let band = 0; band < 5; band++) {
    const y0 = 0.34 + band * 0.12;
    const r0 = rBase - ((y0 - 0.15) / (h * 0.45 - 0.15)) * (rBase - rMid);
    const r1 = rBase - ((y0 + 0.12 - 0.15) / (h * 0.45 - 0.15)) * (rBase - rMid);
    b.addTube(
      [new THREE.Vector3(0, y0, 0), new THREE.Vector3(0, y0 + 0.12, 0)],
      [r0 + 0.008, r1 + 0.008],
      8,
      band % 2 === 0 ? warningYellow : warningBlack,
    );
  }
  // 杆挂式灰钢配电箱（+Z 朝向道路 / 街巷，带门缝、散热百叶、警示牌、抱箍与落地线管）
  const bxY = 2.55;
  b.addBox(0, bxY, 0.17, 0.36, 0.54, 0.22, boxGrey);
  b.addBox(0, bxY, 0.286, 0.3, 0.46, 0.016, boxPanel);
  b.addBox(0, bxY, 0.298, 0.014, 0.42, 0.012, boxGreyDark);
  b.addBox(0.115, bxY - 0.02, 0.3, 0.04, 0.1, 0.02, boxGreyDark);
  b.addBox(0, bxY + 0.14, 0.296, 0.2, 0.018, 0.012, boxGreyDark);
  b.addBox(0, bxY + 0.1, 0.296, 0.2, 0.018, 0.012, boxGreyDark);
  b.addBox(0, bxY - 0.13, 0.296, 0.12, 0.14, 0.012, warningYellow);
  b.addBox(0, bxY - 0.13, 0.304, 0.05, 0.05, 0.012, warningBlack);
  b.addBox(0, 2.84, 0, 0.24, 0.05, 0.24, steelDark);
  b.addBox(0, 2.26, 0, 0.23, 0.05, 0.23, steelDark);
  b.addTube(
    [new THREE.Vector3(0.13, 2.26, 0.14), new THREE.Vector3(0.11, 0.2, 0.12)],
    [0.024, 0.024],
    4,
    conduitGrey,
  );
  // 杆上变压器（+Z 侧悬装油浸式配电变：圆柱油箱 + 散热片 + 顶部套管 + 钢托架）
  const trY = h - 2.55;
  const trZ = 0.36;
  const trBody = new THREE.CylinderGeometry(0.185, 0.185, 0.68, 10, 1);
  _tmpMat.makeTranslation(0, trY, trZ);
  b.add(trBody, _tmpMat, transformerGrey);
  trBody.dispose();
  const trLid = new THREE.CylinderGeometry(0.2, 0.2, 0.055, 10, 1);
  _tmpMat.makeTranslation(0, trY + 0.36, trZ);
  b.add(trLid, _tmpMat, boxGreyDark);
  trLid.dispose();
  const trBase = new THREE.CylinderGeometry(0.2, 0.2, 0.05, 10, 1);
  _tmpMat.makeTranslation(0, trY - 0.36, trZ);
  b.add(trBase, _tmpMat, boxGreyDark);
  trBase.dispose();
  for (const fx of [-0.205, 0.205]) {
    b.addBox(fx, trY, trZ, 0.035, 0.5, 0.24, transformerFin);
  }
  b.addBox(0, trY, trZ + 0.195, 0.2, 0.5, 0.03, transformerFin);
  b.addBox(0, trY, trZ - 0.195, 0.2, 0.5, 0.03, transformerFin);
  for (const ix of [-0.1, 0, 0.1]) {
    b.addTube(
      [
        new THREE.Vector3(ix, trY + 0.38, trZ),
        new THREE.Vector3(ix, trY + 0.56, trZ),
      ],
      [0.034, 0.024],
      5,
      ceramic,
    );
  }
  // 变压器钢托架 + 杆身抱箍
  b.addBox(0, trY + 0.24, 0.17, 0.26, 0.07, 0.36, steel);
  b.addBox(0, trY - 0.24, 0.17, 0.26, 0.07, 0.36, steel);
  b.addBox(0, trY + 0.24, 0, 0.24, 0.09, 0.24, steelDark);
  b.addBox(0, trY - 0.24, 0, 0.24, 0.09, 0.24, steelDark);
  b.addBox(0, trY - 0.42, 0.2, 0.05, 0.4, 0.05, steelDark);

  return {
    geometry: b.toGeometry(),
    material: getFurnitureMaterial(),
    triangles: b.triangles,
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 添加一根悬链线（抛物线近似）电缆，截面为正三棱柱（3 面 × segments），
 * 抗远距离亚像素闪烁，在亮天空背景下轮廓清晰。
 */
function addCablePrism(
  b: FurnitureBuilder,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  sag: number,
  radius: number,
  color: RGB,
  segments: number,
  sway = 0,
): void {
  const dx = x1 - x0;
  const dz = z1 - z0;
  const len = Math.hypot(dx, dz);
  if (len < 0.2) return;
  const nx = dz / len;
  const nz = -dx / len;
  const rings: Array<Array<[number, number, number]>> = [];
  const up = new THREE.Vector3(0, 1, 0);
  const tangent = new THREE.Vector3();
  const side = new THREE.Vector3();
  const up2 = new THREE.Vector3();
  const dir = new THREE.Vector3();
  for (let s = 0; s <= segments; s++) {
    const t = s / segments;
    const arc = 4 * t * (1 - t);
    const y = y0 + (y1 - y0) * t - sag * arc;
    const swayOff = sway * Math.sin(Math.PI * t) * (0.6 + 0.4 * Math.sin(Math.PI * 2 * t));
    const x = x0 + dx * t + nx * swayOff;
    const z = z0 + dz * t + nz * swayOff;
    // 相邻采样点差分切线
    const tPrev = Math.max(0, (s - 1) / segments);
    const tNext = Math.min(1, (s + 1) / segments);
    const yPrev = y0 + (y1 - y0) * tPrev - sag * 4 * tPrev * (1 - tPrev);
    const yNext = y0 + (y1 - y0) * tNext - sag * 4 * tNext * (1 - tNext);
    tangent.set(dx * (tNext - tPrev), yNext - yPrev, dz * (tNext - tPrev));
    if (tangent.lengthSq() < 1e-8) tangent.set(dx, 0, dz);
    tangent.normalize();
    side.crossVectors(tangent, up);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize();
    up2.crossVectors(side, tangent).normalize();
    const ring: Array<[number, number, number]> = [];
    for (let k = 0; k < 3; k++) {
      const a = Math.PI / 2 + (k * Math.PI * 2) / 3;
      const ca = Math.cos(a);
      const sa = Math.sin(a);
      dir
        .set(
          side.x * ca + up2.x * sa,
          side.y * ca + up2.y * sa,
          side.z * ca + up2.z * sa,
        )
        .normalize();
      ring.push([x + dir.x * radius, y + dir.y * radius, z + dir.z * radius]);
    }
    rings.push(ring);
  }
  for (let s = 0; s < segments; s++) {
    const r0 = rings[s];
    const r1 = rings[s + 1];
    for (let k = 0; k < 3; k++) {
      const k1 = (k + 1) % 3;
      b.addQuadFace(r0[k], r1[k], r1[k1], r0[k1], color);
    }
  }
}

interface UtilityPoleStation {
  x: number;
  z: number;
  sumTx: number;
  sumTz: number;
  tx: number;
  tz: number;
}

/**
 * 沿折线布置水泥电线杆与下垂电缆。
 *
 * 全部输出仅 2 个 Draw Call：
 *   1. 电杆 + 双横担 + 绝缘子（1 个 InstancedMesh）；
 *   2. 全部悬链线电缆合并为 1 个 BufferGeometry（三棱柱截面，DoubleSide 暗色 Basic 材质）。
 * 折线拐点处自动落杆并以角平分线方向布置横担；相邻电杆间 2–4 根并行电缆下垂 0.42–0.78 m；
 * 每隔 dropEvery 根电杆生成 1–2 根跨街入户引下线（较低高度、较小垂度）。
 */
export function createOverheadUtilityLines(
  polylines: Array<Array<[number, number]>>,
  options: OverheadUtilityOptions = {},
): OverheadUtilityLineSystem {
  const group = new THREE.Group();
  const name = options.name ?? 'overhead-utility-lines';
  group.name = name;

  const yBase = options.y ?? 0;
  const poleHeight = Math.max(6, options.poleHeight ?? UTILITY_POLE_HEIGHT);
  const maxSpan = Math.max(6, options.maxSpan ?? UTILITY_POLE_MAX_SPAN);
  const cablesPerSpan = clamp(Math.round(options.cablesPerSpan ?? 3), 1, 4);
  const sagRange = options.sagRange ?? [0.42, 0.78];
  const sagMin = Math.max(0.05, Math.min(sagRange[0], sagRange[1]));
  const sagMax = Math.max(sagMin, Math.max(sagRange[0], sagRange[1]));
  const dropEvery = Math.max(0, Math.round(options.dropEvery ?? 4));
  const dropLenRange = options.dropLengthRange ?? [6, 10];
  const thickness = clamp(options.cableThickness ?? 0.04, 0.02, 0.09);
  const cableRadius = thickness * 0.56;
  const rng = mulberry32(options.seed ?? 20240623);

  // --- 1. 沿折线布置杆位与档距 ---
  const poles: UtilityPoleStation[] = [];
  const poleIndex = new Map<string, number>();
  const spans: Array<{ a: number; b: number }> = [];
  const spanSeen = new Set<string>();

  const getOrCreatePole = (x: number, z: number, tx: number, tz: number): number => {
    const key = `${Math.round(x * 2)}|${Math.round(z * 2)}`;
    let idx = poleIndex.get(key);
    if (idx === undefined) {
      idx = poles.length;
      poleIndex.set(key, idx);
      poles.push({ x, z, sumTx: tx, sumTz: tz, tx, tz });
    } else {
      poles[idx].sumTx += tx;
      poles[idx].sumTz += tz;
    }
    return idx;
  };

  for (const raw of polylines) {
    const pts: Array<[number, number]> = [];
    for (const p of raw) {
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      const last = pts[pts.length - 1];
      if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) < 0.2) continue;
      pts.push([p[0], p[1]]);
    }
    if (pts.length < 2) continue;
    for (let s = 0; s < pts.length - 1; s++) {
      const ax = pts[s][0];
      const az = pts[s][1];
      const bx = pts[s + 1][0];
      const bz = pts[s + 1][1];
      const segLen = Math.hypot(bx - ax, bz - az);
      if (segLen < 0.5) continue;
      const tx = (bx - ax) / segLen;
      const tz = (bz - az) / segLen;
      const nSub = Math.max(1, Math.ceil(segLen / maxSpan));
      let prevPole = -1;
      for (let i = 0; i <= nSub; i++) {
        const t = i / nSub;
        const px = ax + (bx - ax) * t;
        const pz = az + (bz - az) * t;
        const idx = getOrCreatePole(px, pz, tx, tz);
        if (prevPole >= 0 && prevPole !== idx) {
          const key = prevPole < idx ? `${prevPole}-${idx}` : `${idx}-${prevPole}`;
          if (!spanSeen.has(key)) {
            spanSeen.add(key);
            spans.push({ a: prevPole, b: idx });
          }
        }
        prevPole = idx;
      }
    }
  }

  // 角平分线作为最终杆向（本地 +Z 沿线路切向，本地 +X 为横担 / 电缆横向）
  for (const p of poles) {
    const len = Math.hypot(p.sumTx, p.sumTz);
    if (len > 1e-6) {
      p.tx = p.sumTx / len;
      p.tz = p.sumTz / len;
    } else {
      p.tx = 0;
      p.tz = 1;
    }
  }

  if (poles.length === 0) {
    const empty: OverheadUtilityLineSystem = {
      group,
      poleMesh: null,
      wireMesh: null,
      poleCount: 0,
      spanCount: 0,
      cableCount: 0,
      dropCount: 0,
      stats: {
        poles: 0,
        spans: 0,
        cables: 0,
        drops: 0,
        trianglesPoles: 0,
        trianglesWires: 0,
        drawCalls: 0,
      },
      dispose(): void {
        group.removeFromParent();
      },
    };
    return empty;
  }

  // --- 2. 电杆 InstancedMesh（Draw Call #1） ---
  const poleKit = buildUtilityPoleKit(poleHeight);
  const poleGeometry = poleKit.geometry;
  const poleMesh = new THREE.InstancedMesh(
    poleGeometry,
    poleKit.material,
    Math.max(1, poles.length),
  );
  poleMesh.name = `${name}-poles`;
  poleMesh.frustumCulled = false;
  // Wave 11：Shot 13 前景水泥电线杆必须投射清晰长影（原先上游传 castShadow:false → 仅 AO 接触暗）
  poleMesh.castShadow = true;
  poleMesh.receiveShadow = options.receiveShadow ?? false;
  for (let i = 0; i < poles.length; i++) {
    const p = poles[i];
    const yaw = Math.atan2(p.tx, p.tz);
    _tmpEuler.set(0, yaw, 0);
    _tmpQuat.setFromEuler(_tmpEuler);
    _tmpPos.set(p.x, yBase, p.z);
    _tmpScale.set(1, 1, 1);
    _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
    poleMesh.setMatrixAt(i, _tmpMat);
  }
  poleMesh.count = poles.length;
  poleMesh.instanceMatrix.needsUpdate = true;
  group.add(poleMesh);

  // --- 3. 悬链线电缆合并几何（Draw Call #2） ---
  const wireBuilder = new FurnitureBuilder();
  const cableDark: RGB = rgb(0x14161a);
  const cableSoft: RGB = rgb(0x1d2025);
  const cableColors: [RGB, RGB] = [cableDark, cableSoft];

  const armY1 = poleHeight - 0.72;
  const armY2 = poleHeight - 1.24;
  const attachTop = yBase + armY1 + 0.27;
  const attachLow = yBase + armY2 + 0.27;

  // 电缆挂点与收细后的绝缘子位置一一对应（上担 ±0.58 / ±0.20，下担 ±0.40 / 0）
  const cableSpecByCount: Record<number, Array<{ x: number; y: number }>> = {
    1: [{ x: 0.2, y: attachTop }],
    2: [
      { x: -0.58, y: attachTop },
      { x: 0.58, y: attachTop },
    ],
    3: [
      { x: -0.58, y: attachTop },
      { x: 0.58, y: attachTop },
      { x: 0, y: attachLow },
    ],
    4: [
      { x: -0.58, y: attachTop },
      { x: -0.2, y: attachTop },
      { x: 0.2, y: attachTop },
      { x: 0.58, y: attachTop },
    ],
  };
  const cableSpecs = cableSpecByCount[cablesPerSpan];

  let mainCableCount = 0;
  for (const span of spans) {
    const pa = poles[span.a];
    const pb = poles[span.b];
    const spanLen = Math.hypot(pb.x - pa.x, pb.z - pa.z);
    if (spanLen < 0.5) continue;
    const segments = clamp(Math.round(spanLen / 2.4), 6, 16);
    // 各杆横向基向量：本地 +X = (tz, -tx)
    const laX = pa.tz;
    const laZ = -pa.tx;
    const lbX = pb.tz;
    const lbZ = -pb.tx;
    for (let c = 0; c < cableSpecs.length; c++) {
      const spec = cableSpecs[c];
      const x0 = pa.x + laX * spec.x;
      const z0 = pa.z + laZ * spec.x;
      const x1 = pb.x + lbX * spec.x;
      const z1 = pb.z + lbZ * spec.x;
      const sag =
        sagMin + (sagMax - sagMin) * rng() +
        (c - (cableSpecs.length - 1) / 2) * 0.035;
      const radius = cableRadius * (0.86 + rng() * 0.24);
      const sway = (rng() - 0.5) * 0.18;
      addCablePrism(
        wireBuilder,
        x0,
        spec.y,
        z0,
        x1,
        spec.y,
        z1,
        sag,
        radius,
        cableColors[c % 2],
        segments,
        sway,
      );
      mainCableCount += 1;
    }
  }

  // --- 4. 跨街入户引下线（较低高度、交替两侧） ---
  let dropCount = 0;
  if (dropEvery > 0) {
    const dropMin = Math.min(dropLenRange[0], dropLenRange[1]);
    const dropMax = Math.max(dropLenRange[0], dropLenRange[1]);
    let groupIndex = 0;
    for (let i = 0; i < poles.length; i++) {
      if ((i + 1) % dropEvery !== 0) continue;
      const p = poles[i];
      const sideSign = groupIndex % 2 === 0 ? 1 : -1;
      groupIndex += 1;
      const latX = p.tz;
      const latZ = -p.tx;
      const startX = p.x + latX * 0.16 * sideSign;
      const startZ = p.z + latZ * 0.16 * sideSign;
      const startY = yBase + poleHeight - 2.85 - rng() * 0.35;
      const len = dropMin + (dropMax - dropMin) * rng();
      const endX = startX + latX * sideSign * len + p.tx * (rng() - 0.5) * 1.4;
      const endZ = startZ + latZ * sideSign * len + p.tz * (rng() - 0.5) * 1.4;
      const endY = yBase + 4.9 + rng() * 0.7;
      const sag = 0.16 + rng() * 0.18;
      addCablePrism(
        wireBuilder,
        startX,
        startY,
        startZ,
        endX,
        endY,
        endZ,
        sag,
        cableRadius * (0.82 + rng() * 0.2),
        cableColors[dropCount % 2],
        8,
        (rng() - 0.5) * 0.1,
      );
      dropCount += 1;
      // 部分电杆带第二根并排引下线
      if (rng() > 0.55) {
        const off = 0.24;
        addCablePrism(
          wireBuilder,
          startX + p.tx * off,
          startY - 0.12,
          startZ + p.tz * off,
          endX + p.tx * off,
          endY + 0.18,
          endZ + p.tz * off,
          sag + 0.06 + rng() * 0.1,
          cableRadius * 0.78,
          cableColors[(dropCount + 1) % 2],
          8,
          (rng() - 0.5) * 0.1,
        );
        dropCount += 1;
      }
    }
  }

  const wireTriangles = wireBuilder.triangles;
  let wireMesh: THREE.Mesh | null = null;
  let wireMaterial: THREE.MeshBasicMaterial | null = null;
  let wireGeometry: THREE.BufferGeometry | null = null;
  if (wireTriangles > 0) {
    wireGeometry = wireBuilder.toGeometry();
    wireMaterial = new THREE.MeshBasicMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
    });
    wireMesh = new THREE.Mesh(wireGeometry, wireMaterial);
    wireMesh.name = `${name}-wires`;
    wireMesh.frustumCulled = false;
    wireMesh.castShadow = false;
    wireMesh.receiveShadow = false;
    group.add(wireMesh);
  }

  const poleTriangles = poleKit.triangles;
  const cableCount = mainCableCount + dropCount;

  return {
    group,
    poleMesh,
    wireMesh,
    poleCount: poles.length,
    spanCount: spans.length,
    cableCount,
    dropCount,
    stats: {
      poles: poles.length,
      spans: spans.length,
      cables: cableCount,
      drops: dropCount,
      trianglesPoles: poles.length * poleTriangles,
      trianglesWires: wireTriangles,
      drawCalls: poles.length > 0 ? (wireTriangles > 0 ? 2 : 1) : 0,
    },
    dispose(): void {
      poleMesh.dispose();
      poleGeometry.dispose();
      wireMesh?.removeFromParent();
      wireGeometry?.dispose();
      wireMaterial?.dispose();
      group.removeFromParent();
    },
  };
}

// ===========================================================================
// 10. 组合 kit（便于一次性构建 + 查看面数预算）
// ===========================================================================

export interface StreetFurnitureKits {
  material: THREE.MeshStandardMaterial;
  guardrail: FurnitureKit;
  lampDouble: FurnitureKit;
  lampSingle: FurnitureKit;
  balustrade: FurnitureKit;
  busShelter: FurnitureKit;
  treePit: FurnitureKit;
  distributionBox: FurnitureKit;
  trashBin: FurnitureKit;
  trafficLightStructureTriangles: number;
  roadNameSupportTriangles: number;
  triangles: {
    guardrail: number;
    lampDouble: number;
    lampSingle: number;
    balustrade: number;
    busShelter: number;
    treePit: number;
    distributionBox: number;
    trashBin: number;
  };
  dispose(): void;
}

/** 一次性构建全部静态街道家具共享 kit */
export function createStreetFurnitureKits(): StreetFurnitureKits {
  const material = getFurnitureMaterial();
  const guardrail = buildGuardrailKit();
  const lampDouble = buildDoubleArmLampKit();
  const lampSingle = buildSingleArmLampKit();
  const balustrade = buildStoneBalustradeKit();
  const busShelter = buildBusShelterKit();
  const treePit = buildTreePitKit();
  const distributionBox = buildDistributionBoxKit();
  const trashBin = buildTrashBinKit();
  const signalGeom = buildSignalStructureGeometry();
  const signalTris = (signalGeom.getIndex()?.count ?? 0) / 3;
  signalGeom.dispose();
  const signGeom = buildRoadNameSupportGeometry();
  const signTris = (signGeom.getIndex()?.count ?? 0) / 3;
  signGeom.dispose();

  return {
    material,
    guardrail,
    lampDouble,
    lampSingle,
    balustrade,
    busShelter,
    treePit,
    distributionBox,
    trashBin,
    trafficLightStructureTriangles: signalTris,
    roadNameSupportTriangles: signTris,
    triangles: {
      guardrail: guardrail.triangles,
      lampDouble: lampDouble.triangles,
      lampSingle: lampSingle.triangles,
      balustrade: balustrade.triangles,
      busShelter: busShelter.triangles,
      treePit: treePit.triangles,
      distributionBox: distributionBox.triangles,
      trashBin: trashBin.triangles,
    },
    dispose(): void {
      guardrail.geometry.dispose();
      lampDouble.geometry.dispose();
      lampDouble.duskGlow?.geometry.dispose();
      lampSingle.geometry.dispose();
      lampSingle.duskGlow?.geometry.dispose();
      balustrade.geometry.dispose();
      busShelter.geometry.dispose();
      treePit.geometry.dispose();
      distributionBox.geometry.dispose();
      trashBin.geometry.dispose();
    },
  };
}
