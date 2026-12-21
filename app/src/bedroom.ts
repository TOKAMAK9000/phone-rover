import * as THREE from 'three'
import { FLOOR_Y } from './rover-geometry.ts'
import { box, contact, cylinder, group, matte, mesh, rod, surface } from './scene-parts.ts'
import { plaster, printArt, viewOutside, weave, wood } from './bedroom-textures.ts'

const PI = Math.PI
export const NORTH_Z = -0.52

export function buildBedroom(scene: THREE.Scene) {
  const oak = wood()
  const trim = matte(0xf5f2e9)
  const bronze = matte(0x74604b, 0.42, 0.5)
  const sun = new THREE.DirectionalLight(0xfff8ed, 1.66)
  sun.target.position.set(0, 0, 1.58)
  sun.position.set(4.2, 4.6, 3.38)
  sun.castShadow = true
  Object.assign(sun.shadow.camera, { left: -3, right: 3, top: 3, bottom: -3, near: 0.1, far: 11 })
  sun.shadow.camera.updateProjectionMatrix()
  sun.shadow.mapSize.set(2048, 2048)
  sun.shadow.normalBias = 0.003
  sun.shadow.bias = -0.00035
  sun.shadow.radius = 4
  sun.shadow.intensity = 0.78
  const fill = new THREE.DirectionalLight(0xfff5eb, 0.62)
  fill.position.set(-1.6, 2, -1)
  const daylight = new THREE.PointLight(0xe4f2ff, 0.94, 4)
  daylight.position.set(1.49, 0.99, 1.18)
  const overhead = new THREE.PointLight(0xffecd2, 1.14, 4)
  overhead.position.set(0, 1.74, 1.55)
  scene.add(sun, sun.target, fill, daylight, overhead, new THREE.HemisphereLight(0xfffefa, 0xe3d5c6, 1.45))

  const floor = mesh(scene, new THREE.PlaneGeometry(3.8, 4.2), wood(true), 0, FLOOR_Y, 1.58)
  floor.rotation.x = -PI / 2
  const rug = group(scene, 0.675, FLOOR_Y, 2.445)
  box(rug, weave(0xf2dfbe, 6, 8), 0, 0.002, 0, 1.85, 0.004, 2.25, 0.002)
  const thread = matte(0xc0ac91)
  for (const side of [-1, 1]) {
    for (const inset of [0.032, 0.048]) {
      box(rug, thread, side * (0.925 - inset), 0.004, 0, 0.006, 0.0004, 2.25 - 2 * inset, 0)
      box(rug, thread, 0, 0.004, side * (1.125 - inset), 1.85 - 2 * inset, 0.0004, 0.006, 0)
    }
  }

  // 每面墙局部 +Z 朝室内，局部 y 保持桌面零点。门洞处断开踢脚线。
  const planes = new Map<THREE.Group, THREE.Plane>()
  function partition(name: string, x: number, y: number, z: number, yaw: number) {
    const part = group(scene, x, y, z, yaw)
    part.name = name
    if (name === 'ceiling') part.rotation.x = PI / 2
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(part.quaternion)
    planes.set(part, new THREE.Plane().setFromNormalAndCoplanarPoint(normal, part.position))
    return part
  }
  const north = partition('northWall', 0, 0, NORTH_Z, 0)
  const south = partition('southWall', 0, 0, 3.68, PI)
  const east = partition('eastWall', 1.9, 0, 1.58, -PI / 2)
  const west = partition('westWall', -1.9, 0, 1.58, PI / 2)
  const ceiling = partition('ceiling', 0, 1.96, 1.58, 0)

  function wall(part: THREE.Group, width: number, shadows: number[][]) {
    const material = plaster(width, shadows)
    function panel(left: number, right: number, bottom = FLOOR_Y, top = 1.96) {
      const geo = new THREE.PlaneGeometry(right - left, top - bottom)
      const uv = geo.attributes.uv
      for (let i = 0; i < uv.count; i++) {
        uv.setXY(i, 0.5 + (left + uv.getX(i) * (right - left)) / width, (bottom - FLOOR_Y + uv.getY(i) * (top - bottom)) / 2.7)
      }
      mesh(part, geo, material, (left + right) / 2, (bottom + top) / 2, 0)
    }
    if (part === east) {
      panel(-2.1, -1.08)
      panel(0.28, 2.1)
      panel(-1.08, 0.28, FLOOR_Y, 0.16)
      panel(-1.08, 0.28, 1.46)
    } else panel(-width / 2, width / 2)
    const runs = part === west ? [[-2.1, 0.49], [1.45, 2.1]] : [[-width / 2, width / 2]]
    for (const [a, b] of runs) box(part, trim, (a + b) / 2, FLOOR_Y + 0.04, 0.008, b - a, 0.08, 0.016)
  }
  wall(north, 3.8, [[0, 0.744, 0.76, 0.04, 18], [0.72, 0.62, 0.42, 0.54, 10]])
  wall(south, 3.8, [[-1.01, 0.86, 0.9, 0.44, 12], [-1.01, -0.24, 1.46, 1.04, 32]])
  wall(east, 4.2, [[-1.65, 0, 0.77, 1.5, 48]])
  wall(west, 4.2, [[0.97, 0.3, 0.94, 2.12, 13], [-0.98, 0.34, 1.16, 2.14, 54]])
  mesh(ceiling, new THREE.PlaneGeometry(3.8, 4.2), matte(0xfffdf8), 0, 0, 0)
  cylinder(ceiling, trim, 0, -0.03, 0.025, 0.23, 0.05).rotation.x = PI / 2
  cylinder(ceiling, new THREE.MeshBasicMaterial({ color: 0xfff6de }), 0, -0.03, 0.051, 0.22, 0.006).rotation.x = PI / 2

  function artwork(parent: THREE.Group, x: number, y: number, w: number, h: number) {
    box(parent, oak, x, y, 0.014, w, h, 0.028)
    mesh(parent, new THREE.PlaneGeometry(w - 0.03, h - 0.03),
      new THREE.MeshStandardMaterial({ map: printArt(w > h) }), x, y, 0.029)
  }
  artwork(north, 0.72, 0.62, 0.42, 0.54)
  artwork(south, -1.01, 0.86, 0.9, 0.44)
  box(north, oak, 0, 0.76, 0.085, 0.76, 0.026, 0.17)
  books(north, -0.31, 0.773, 0.23, 0.15, 2)
  vase(north, 0.24, 0.773, 0.082, 0.74)
  const clock = group(north, -0.68, 0.7, 0.01)
  cylinder(clock, bronze, 0, 0, 0, 0.14, 0.022).rotation.x = PI / 2
  cylinder(clock, trim, 0, 0, 0.012, 0.132, 0.004).rotation.x = PI / 2
  for (let i = 0; i < 12; i++) {
    const angle = i * PI / 6
    box(clock, bronze, -0.113 * Math.sin(angle), 0.113 * Math.cos(angle), 0.016, 0.004, 0.015, 0.003, 0).rotation.z = angle
  }
  rod(clock, bronze, [0, 0, 0.019], [-0.055, 0.04, 0.019], 0.004)
  rod(clock, bronze, [0, 0, 0.019], [0.08, 0.048, 0.019], 0.003)
  buildWindow(group(east, -0.4, 0, 0), trim, bronze, oak)
  buildDoor(group(west, 0.97, 0, 0), trim, bronze, oak)
  const chairOccluders = buildChair(scene)
  const bedOccluders = buildBed(scene, oak, bronze)

  const shelf = group(scene, 1.9, FLOOR_Y, -0.07, -PI / 2)
  box(shelf, matte(0x947457), 0, 0.77, 0.018, 0.78, 1.54, 0.016)
  for (const x of [-0.379, 0.379]) box(shelf, oak, x, 0.77, 0.16, 0.022, 1.54, 0.32)
  for (let i = 0; i <= 4; i++) {
    const y = 0.048 + i * 0.37
    box(shelf, oak, 0, y, 0.16, 0.74, 0.024, 0.32)
    if (i === 4) break
    const base = y + 0.012
    books(shelf, -0.355, base, i === 1 ? 0.67 : 0.35, 0.28, i + 1)
    if (i === 1) continue
    if (i === 3) vase(shelf, 0.18, base, 0.16, 1.2)
    else {
      box(shelf, weave(0xd7ccba, 1, 1), 0.19, base + 0.104, 0.16, 0.302, 0.208, 0.25, 0.01)
      box(shelf, trim, 0.19, base + 0.21, 0.16, 0.31, 0.024, 0.26)
      box(shelf, bronze, 0.19, base + 0.14, 0.286, 0.082, 0.019, 0.004)
    }
  }

  const wardrobe = group(scene, -1.9, FLOOR_Y, 2.56, PI / 2)
  box(wardrobe, oak, 0, 1.08, 0.28, 1.16, 0.56, 2.16).rotation.x = PI / 2
  box(wardrobe, bronze, 0, 1.1, 0.559, 0.012, 2.08, 0.003)
  const paint = matte(0xf3ebdf)
  for (const sign of [-1, 1]) {
    box(wardrobe, paint, sign * 0.282, 1.103, 0.57, 0.558, 2.074, 0.02)
    for (const y of [0.84, 1.33]) rod(wardrobe, bronze, [sign * 0.052, y, 0.58], [sign * 0.052, y, 0.61], 0.007)
    cylinder(wardrobe, bronze, sign * 0.052, 1.085, 0.61, 0.009, 0.54)
  }

  const position = new THREE.Vector3()
  const origin = new THREE.Vector3()
  const ray = new THREE.Ray(position)
  const hit = new THREE.Vector3()
  const tallFurniture = [shelf, wardrobe].map(object => ({ object, bounds: new THREE.Box3().setFromObject(object) }))
  function setViewCamera(camera: THREE.Camera | null, focus?: THREE.Vector3) {
    camera?.getWorldPosition(position)
    for (const [part, plane] of planes) part.visible = !camera || plane.distanceToPoint(position) >= 0.08
    // 低角度从高柜后方环绕时，柜体也可能挡住当前关注中心。
    if (camera) camera.getWorldDirection(ray.direction)
    const targetDistSq = camera ? position.distanceToSquared(focus ?? origin) : Infinity
    for (const { object, bounds } of tallFurniture) {
      object.visible = !camera || !ray.intersectBox(bounds, hit) || hit.distanceToSquared(position) > targetDistSq
    }
  }
  const occluders: THREE.Object3D[] = [...chairOccluders, ...bedOccluders, shelf, wardrobe]
  return { setViewCamera, oak, occluders }
}

// 书脊、烫印和纸页按层合批，避免整排书产生数百次独立绘制。
function books(parent: THREE.Group, left: number, y: number, length: number, front: number, seed: number) {
  const colors = [0x62726c, 0xb67559, 0xf0dfc2, 0x445667, 0x936f54, 0xc9ae80, 0x969f91]
  const count = Math.floor(length / 0.034)
  const batch = new THREE.InstancedMesh(new THREE.BoxGeometry(), matte(0xffffff), count * 4)
  const transform = new THREE.Matrix4()
  let index = 0
  function block(x: number, h: number, z: number, w: number, height: number, d: number, color: number) {
    batch.setMatrixAt(index, transform.makeScale(w, height, d).setPosition(x, y + h, z))
    batch.setColorAt(index++, new THREE.Color(color))
  }
  for (let i = 0; i < count; i++) {
    const w = 0.027 + 0.006 * ((i + seed) % 3)
    const x = left + w / 2, h = 0.2 + 0.01 * ((i * 3 + seed) % 7)
    const z = front - 0.008 * ((i + seed) % 3)
    block(x, h / 2, z - 0.07, w, h, 0.14, colors[(seed + i * 5 + Math.floor(i / 3)) % colors.length])
    block(x, h, z - 0.071, w - 0.005, 0.001, 0.131, 0xe8dfcd)
    block(x, h * 0.8, z, w * 0.65, 0.006, 0.001, 0xeedcb9)
    block(x, 0.027, z, w, 0.002, 0.001, 0xceb381)
    left += w + 0.001
  }
  parent.add(batch)
}

function vase(parent: THREE.Group, x: number, y: number, z: number, size: number) {
  const profile = [[0, 0], [0.04, 0], [0.067, 0.055], [0.063, 0.09], [0.026, 0.14], [0.026, 0.18], [0.021, 0.18], [0.021, 0.12]]
  const vase = mesh(parent, new THREE.LatheGeometry(profile.map(([r, h]) => new THREE.Vector2(r, h)), 32), matte(0x9cae9e), x, y, z)
  vase.scale.setScalar(size)
}

function buildWindow(window: THREE.Group, trim: THREE.Material, bronze: THREE.Material, oak: THREE.Material) {
  mesh(window, new THREE.PlaneGeometry(1.38, 1.32), new THREE.MeshBasicMaterial({ map: viewOutside() }), 0, 0.81, -0.09)
  for (const sign of [-1, 1]) {
    box(window, trim, sign * 0.665, 0.81, -0.031, 0.05, 1.32, 0.13)
    box(window, trim, 0, 0.81 + sign * 0.632, -0.031, 1.37, 0.046, 0.13)
    box(window, trim, sign * 0.016, 0.81, -0.03, 0.029, 1.24, 0.05)
  }
  box(window, trim, 0, 0.758, -0.036, 1.32, 0.032, 0.038)
  box(window, oak, 0, 0.156, 0.024, 1.49, 0.026, 0.16)
  rod(window, bronze, [-0.91, 1.58, 0.123], [0.91, 1.58, 0.123], 0.012)
  const linen = weave(0xe6d7bf, 1, 6)
  linen.side = THREE.DoubleSide
  for (const sign of [-1, 1]) {
    rod(window, bronze, [sign * 0.842, 1.58, 0], [sign * 0.842, 1.58, 0.123], 0.009)
    for (let i = 0; i < 6; i++) {
      mesh(window, new THREE.TorusGeometry(0.019, 0.003, 6, 18), bronze, sign * (0.542 + i * 0.058), 1.57, 0.123).rotation.y = PI / 2
    }
    const curtain = surface(100, 28, (u, v) => {
      const t = 10 * PI * u + (1 - v) * Math.sin(5 * v + 7 * u)
      const x = sign * (0.685 + (u - 0.5) * (0.305 + 0.067 * (1 - v)) + 0.028 * Math.sin(v * PI))
      return [x, -0.64 + 2.2 * v + 0.006 * Math.cos(t), 0.128 + (0.038 + 0.009 * Math.sin(v * PI)) * Math.sin(t)]
    })
    mesh(window, curtain, linen, 0, 0, 0)
  }
}

function buildDoor(door: THREE.Group, trim: THREE.Material, bronze: THREE.Material, oak: THREE.Material) {
  box(door, bronze, 0, 0.29, 0.004, 0.86, 2.06, 0.008)
  box(door, oak, 0, 0.29, 0.014, 2.05, 0.85, 0.019).rotation.z = PI / 2
  for (const x of [-0.455, 0.455]) box(door, trim, x, 0.29, 0.024, 0.05, 2.06, 0.048)
  box(door, trim, 0, 1.345, 0.024, 0.96, 0.05, 0.048)
  for (const y of [-0.28, 0.08, 0.4, 0.86]) box(door, bronze, 0, y, 0.024, 0.85, 0.004, 0.002, 0)
  for (const y of [0.24, 0.15]) cylinder(door, bronze, -0.346, y, 0.03, 0.027, 0.012).rotation.x = PI / 2
  rod(door, bronze, [-0.346, 0.24, 0.03], [-0.346, 0.24, 0.083], 0.011)
  box(door, bronze, -0.284, 0.24, 0.083, 0.143, 0.02, 0.021, 0.008)
  box(door, trim, -0.625, 0.4, 0.012, 0.086, 0.086, 0.024)
  box(door, matte(0xe9e3d9), -0.625, 0.4, 0.026, 0.059, 0.06, 0.01).rotation.x = -0.1
}

function buildChair(scene: THREE.Scene) {
  const chair = group(scene, 0, FLOOR_Y, 0.66)
  const frame = matte(0x373b3b, 0.52, 0.32)
  const fabric = weave(0x687275, 2, 2)
  const rubber = matte(0x262829)
  contact(chair, 0.59, 0.57, 0.21, true)
  for (let i = 0; i < 5; i++) {
    const leg = group(chair, 0, 0, 0, i * 2 * PI / 5)
    box(leg, frame, 0, 0.092, 0.143, 0.04, 0.031, 0.29, 0.012).rotation.x = 0.16
    cylinder(leg, frame, 0, 0.054, 0.277, 0.014, 0.04)
    for (const x of [-0.014, 0.014]) cylinder(leg, rubber, x, 0.03, 0.285, 0.03, 0.019).rotation.z = PI / 2
  }
  cylinder(chair, frame, 0, 0.162, 0, 0.033, 0.18)
  cylinder(chair, matte(0xc3c6c6, 0.26, 0.74), 0, 0.309, 0, 0.019, 0.15)
  box(chair, frame, 0, 0.385, 0, 0.34, 0.044, 0.36, 0.02)
  const seat = box(chair, fabric, 0, 0.43, 0, 0.48, 0.06, 0.46, 0.03)
  for (const sign of [-1, 1]) {
    const x = sign * 0.255
    rod(chair, frame, [sign * 0.155, 0.375, 0.045], [x, 0.39, 0.045], 0.015)
    box(chair, frame, x, 0.5, 0.045, 0.023, 0.226, 0.044, 0.011)
    box(chair, rubber, x, 0.622, 0, 0.058, 0.031, 0.23, 0.014)
    rod(chair, frame, [sign * 0.138, 0.384, 0.16], [sign * 0.138, 0.561, 0.248], 0.016)
  }
  // 仅在深度方向弯曲，靠背顶面离地恰好 76 cm。
  const back = new THREE.BoxGeometry(0.464, 0.243, 0.052, 32, 16, 4)
  const p = back.attributes.position
  const point = new THREE.Vector3()
  const inner = new THREE.Vector3(0.207, 0.0965, 0.001)
  const low = inner.clone().negate()
  const corner = new THREE.Vector3()
  for (let i = 0; i < p.count; i++) {
    point.fromBufferAttribute(p, i)
    corner.copy(point).clamp(low, inner)
    point.sub(corner).setLength(0.025).add(corner)
    p.setXYZ(i, point.x, point.y, point.z - 1.52 * point.x ** 2 + point.y * 0.16)
  }
  back.computeVertexNormals()
  const backrest = mesh(chair, back, fabric, 0, 0.6385, 0.267)
  return [seat, backrest]
}

function buildBed(scene: THREE.Scene, oak: THREE.Material, bronze: THREE.Material) {
  const bed = group(scene, 1.01, FLOOR_Y, 2.62)
  contact(bed, 1.37, 1.74, 0.32).position.y = 0.005
  for (const x of [-0.644, 0.644]) {
    for (const z of [-0.928, 0.928]) cylinder(bed, oak, x, 0.092, z, 0.04, 0.184, 0.029)
  }
  const bedFrame = box(bed, oak, 0, 0.23, 0, 1.46, 0.14, 2.04, 0.018)
  const headboard = box(bed, weave(0xbba892, 5, 3), 0, 0.52, 0.973, 1.46, 1.04, 0.094, 0.042)
  const mattress = box(bed, matte(0xf4ebe2), 0, 0.41, -0.036, 1.4, 0.22, 1.924, 0.05)
  const pillowcase = weave(0xfff9f0, 2, 1.5)
  for (const sign of [-1, 1]) {
    const pillow = group(bed, sign * 0.317, 0.667, 0.746)
    pillow.rotation.set(0.52, -sign * 0.08, sign * 0.052)
    for (const face of [-1, 1]) {
      const shape = surface(36, 24, (u, v) => {
        const x = face * (2 * u - 1), y = v * 2 - 1
        const puff = ((1 - x * x) * (1 - y * y)) ** 0.42
        return [0.28 * x * (1 - 0.04 * y * y), 0.18 * y * (1 - 0.06 * x * x),
          face * puff * (0.065 + 0.009 * Math.sin(32 * x + y) * y ** 4)]
      })
      mesh(pillow, shape, pillowcase, 0, 0, 0)
    }
  }
  // 被面、翻边、搭毯共用同一套垂坠曲线，床尾和两侧圆弧下垂。
  function drape(color: number, start: number, end: number, lift: number, waves: number, striped = false) {
    const fabric = weave(color, 4, (end - start) * 3)
    fabric.side = THREE.DoubleSide
    const cloth = surface(96, 80, (u, v) => {
      const x = (u - 0.5) * (1.5 + lift * 0.65)
      const z = end - v * (end - start) + 0.009 * Math.sin(8 * x) + 0.004 * Math.cos(18 * x)
      const dx = Math.max(0, Math.abs(x) - 0.646) / (0.104 + lift * 0.325)
      const dz = Math.max(0, -0.924 - z) / 0.144
      const wrinkle = 0.008 * Math.sin(12 * x + z * 3) + 0.004 * Math.cos(22 * x - 9 * z)
        + 0.003 * Math.sin(41 * x + z * 8) + 0.005 * Math.sin(15 * z - 4 * x)
      const hem = 0.028 * Math.pow(Math.abs(2 * v - 1), 18)
      const y = 0.605 + lift + wrinkle - 0.215 * dx ** 2 - 0.225 * dz ** 2 - hem + waves * Math.sin(v * PI * 5)
      const edge = 0.012 * dx * Math.cos(z * 30) - Math.sign(x) * dx ** 3 * dz ** 2 * 0.026
      return [x + edge, y, z - lift * dz * 0.4 + 0.018 * dz ** 3 * dx ** 2]
    })
    if (striped) {
      const uv = cloth.attributes.uv
      const colors = new THREE.BufferAttribute(new Float32Array(uv.count * 3), 3)
      for (let i = 0; i < uv.count; i++) {
        const row = Math.round(uv.getY(i) * 80)
        const stripe = [5, 9, 10, 11, 68, 69, 73].includes(row)
        colors.setXYZ(i, stripe ? 2.25 : 1, stripe ? 1.8 : 1, stripe ? 1.72 : 1)
      }
      cloth.setAttribute('color', colors)
      fabric.vertexColors = true
    }
    mesh(bed, cloth, fabric, 0, 0, 0)
  }
  drape(0xf3ece3, -1.058, 0.552, 0, 0)
  drape(0xfffaf4, 0.257, 0.553, 0.034, 0.004)
  drape(0x83988d, -1.061, -0.61, 0.027, 0.008, true)

  const table = group(scene, -0.06, FLOOR_Y, 3.44, PI)
  const tableBody = box(table, oak, 0, 0.296, 0, 0.46, 0.448, 0.4, 0.009)
  for (const x of [-0.179, 0.179]) {
    for (const z of [-0.148, 0.148]) cylinder(table, oak, x, 0.039, z, 0.022, 0.078)
  }
  for (const y of [0.196, 0.399]) {
    box(table, oak, 0, y, 0.204, 0.426, 0.197, 0.016)
    cylinder(table, bronze, 0, y, 0.226, 0.012, 0.03).rotation.x = PI / 2
  }
  cylinder(table, bronze, 0, 0.53, 0, 0.074, 0.02)
  cylinder(table, bronze, 0, 0.647, 0, 0.008, 0.224)
  const shade = weave(0xffedd5, 2, 1)
  shade.emissive.set(0xffca85)
  shade.emissiveIntensity = 0.64
  cylinder(table, shade, 0, 0.782, 0, 0.09, 0.156, 0.134)
  const light = new THREE.PointLight(0xffc37d, 0.12, 1.38)
  light.position.set(0, 0.81, 0)
  table.add(light)
  return [bedFrame, headboard, mattress, tableBody]
}

