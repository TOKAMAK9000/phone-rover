import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { FLOOR_Y } from './rover-geometry.ts'
import { box, contact, cylinder, group, matte, mesh, rod, surface } from './scene-parts.ts'
import { buildBedroom } from './bedroom.ts'
import { weave } from './bedroom-textures.ts'

export function buildDesk(scene: THREE.Scene) {
  const { setViewCamera, oak, occluders } = buildBedroom(scene)
  const dark = matte(0x292d31, 0.56)
  const alloy = matte(0xbac0c3, 0.46, 0.4)
  const ivory = matte(0xf4f2ec)
  const slate = matte(0x425368)
  contact(scene, 1.82, 0.94, 0.10).position.set(0, FLOOR_Y + 0.0004, 0)
  for (const x of [-0.71, 0.71]) {
    for (const z of [-0.31, 0.31]) {
      box(scene, alloy, x, -0.38, z, 0.055, 0.7, 0.055, 0.008)
      box(scene, dark, x, -0.735, z, 0.052, 0.01, 0.052)
      contact(scene, 0.12, 0.12, 0.20, true).position.set(x, FLOOR_Y + 0.0006, z)
    }
  }
  const top = box(scene, oak, 0, -0.015, 0, 1.6, 0.03, 0.8, 0.009)
  box(scene, matte(0xa7a39c), 0, -0.022, 0, 1.6004, 0.003, 0.8004, 0.0015)
  for (const z of [-0.28, 0.28]) box(scene, alloy, 0, -0.059, z, 1.38, 0.058, 0.032)
  accessories(scene, dark, alloy, ivory)
  const stand = new THREE.Group()
  stand.position.z = -0.28
  scene.add(stand)
  contact(stand, 0.26, 0.16, 0.21).position.y = 0.0023
  box(stand, alloy, 0, 0.006, 0, 0.236, 0.012, 0.14, 0.006)
  box(stand, alloy, 0, 0.116, -0.036, 0.072, 0.224, 0.03)
  const monitor = box(stand, dark, 0, 0.26, -0.009, 0.604, 0.348, 0.018, 0.009)
  box(stand, alloy, 0, 0.26, -0.02, 0.598, 0.342, 0.008)
  const width = 0.33 * 16 / 9
  const display = mesh(stand, new THREE.PlaneGeometry(width, 0.33),
    new THREE.MeshBasicMaterial({ color: 0x26292d, toneMapped: false }), 0, 0.26, 0.0003)
  const video = mesh(stand, new THREE.PlaneGeometry(width, 0.33),
    new THREE.MeshBasicMaterial({ toneMapped: false }), 0, 0.26, 0.0006)
  video.visible = false

  const keyboard = new THREE.Group()
  keyboard.position.z = -0.136
  scene.add(keyboard)
  contact(keyboard, 0.33, 0.11, 0.18).position.y = 0.0024
  box(keyboard, alloy, 0, 0.006, 0, 0.322, 0.012, 0.108)
  const keys = new THREE.InstancedMesh(new RoundedBoxGeometry(0.018, 0.006, 0.017, 1, 0.002), ivory, 70)
  keyboard.add(keys)
  const matrix = new THREE.Matrix4()
  let index = 0
  for (let i = 0; i < 75; i++) {
    const row = Math.floor(i / 15)
    const col = i % 15 - 7
    if (row === 4 && Math.abs(col) <= 2) continue
    keys.setMatrixAt(index++, matrix.makeTranslation(col * 0.021, 0.015, (row - 2) * 0.02))
  }
  box(keyboard, ivory, 0, 0.015, 0.04, 0.102, 0.006, 0.017)

  const mug = new THREE.Group()
  mug.position.set(0.68, 0, 0.288)
  mug.rotation.y = -1.1
  scene.add(mug)
  contact(mug, 0.106, 0.106, 0.25, true)
  const clay = matte(0xbf8973, 0.4)
  const profile = [[0, 0], [0.036, 0], [0.042, 0.006], [0.048, 0.11], [0.047, 0.112],
    [0.043, 0.112], [0.042, 0.11], [0.039, 0.014], [0, 0.014]]
  const cup = mesh(mug, new THREE.LatheGeometry(profile.map(([x, y]) => new THREE.Vector2(x, y)), 48), clay, 0, 0, 0)
  mesh(mug, new THREE.CylinderGeometry(0.042, 0.04, 0.004, 48), matte(0x47312a), 0, 0.096, 0)
  mesh(mug, new THREE.TorusGeometry(0.029, 0.007, 12, 32), clay, 0.047, 0.059, 0)

  const book = new THREE.Group()
  book.position.set(-0.66, 0, 0.224)
  book.rotation.y = -0.18
  scene.add(book)
  contact(book, 0.16, 0.23, 0.18)
  box(book, ivory, 0, 0.014, 0, 0.146, 0.02, 0.209)
  for (const y of [0.002, 0.026]) box(book, slate, 0, y, 0, 0.154, 0.004, 0.216)
  box(book, slate, -0.075, 0.014, 0, 0.008, 0.026, 0.212)
  box(book, dark, 0.049, 0.029, 0, 0.009, 0.002, 0.216)
  const pen = mesh(book, new THREE.CylinderGeometry(0.005, 0.005, 0.143, 16), alloy, -0.029, 0.033, 0)
  pen.rotation.set(Math.PI / 2, 0.22, 0)
  const shadow = contact(scene, 0.19, 0.19, 0.26)
  const wheels = new THREE.Group()
  scene.add(wheels)
  for (const x of [-0.065, 0.065]) {
    for (const z of [-0.049, 0.049]) {
      contact(wheels, 0.056, 0.044, 0.36, true).position.set(x, 0.0008, z)
    }
  }
  // 只让固定物件参与一次性的日光投影，剖切面和移动物件不写入阴影贴图。
  scene.traverse(obj => {
    if (!(obj instanceof THREE.Mesh) || !obj.material.isMeshStandardMaterial) return
    obj.receiveShadow = true
    obj.castShadow = !(obj.geometry instanceof THREE.PlaneGeometry && obj.geometry.parameters.widthSegments === 1)
      && obj.parent?.name !== 'ceiling'
  })
  return { setViewCamera, display, video, monitor, cup, top, shadow, wheels, occluders }
}

/** 头部局部 +Z 是脸的朝向。表情和耳机在桌面全景与手机特写中共用同一套几何。 */
export function buildHead(head: THREE.Group) {
  const skin = matte(0xf1c5a6)
  const hair = matte(0x393331)
  const ink = matte(0x242323)
  const pad = matte(0x303943)
  const shell = matte(0xe5e9ee, 0.42, 0.16)
  const blue = matte(0x315d87)
  const white = new THREE.MeshBasicMaterial({ color: 0xffffff })
  const sphere = new THREE.SphereGeometry(1, 32, 24)
  function oval(material: THREE.Material, x: number, y: number, z: number, a: number, b: number, c: number) {
    const obj = mesh(head, sphere, material, x, y, z)
    obj.scale.set(a, b, c)
    return obj
  }
  function curve(material: THREE.Material, points: number[][], thickness: number) {
    const line = new THREE.CatmullRomCurve3(points.map(([x, y, z]) => new THREE.Vector3(x, y, z)))
    return mesh(head, new THREE.TubeGeometry(line, 24, thickness, 8), material, 0, 0, 0)
  }

  oval(skin, 0, 0, 0.006, 0.091, 0.104, 0.086)
  oval(skin, 0, -0.1, -0.002, 0.042, 0.034, 0.04)
  oval(blue, 0, -0.132, -0.005, 0.102, 0.026, 0.066)
  oval(hair, 0, 0.018, -0.026, 0.101, 0.109, 0.088)
  oval(hair, -0.032, 0.078, 0.042, 0.062, 0.033, 0.048).rotation.z = 0.36
  oval(hair, 0.053, 0.069, 0.039, 0.044, 0.027, 0.041).rotation.z = -0.64
  const band = mesh(head, new THREE.TorusGeometry(0.109, 0.009, 12, 48, Math.PI), shell, 0, 0, -0.012)
  band.scale.set(1, 1.23, 1.7)
  const eyes: THREE.Mesh[] = []
  for (const sign of [-1, 1]) {
    oval(pad, 0.095 * sign, -0.005, -0.006, 0.024, 0.052, 0.043)
    oval(shell, 0.11 * sign, -0.005, -0.006, 0.019, 0.047, 0.04)
    oval(blue, 0.127 * sign, -0.005, -0.006, 0.003, 0.021, 0.018)
    const x = sign * 0.032
    const eye = oval(ink, x, 0.004, 0.086, 0.009, 0.014, 0.006)
    eyes.push(eye)
    mesh(eye, sphere, white, -0.23, 0.32, 0.93).scale.set(0.27, 0.18, 0.25)
    curve(hair, [[x * 0.6, 0.029, 0.087], [x, 0.033, 0.082], [x * 1.4, 0.028, 0.077]], 0.003)
    oval(matte(0xe3a28b), sign * 0.051, -0.022, 0.074, 0.013, 0.005, 0.003).rotation.y = sign * 0.58
  }
  oval(skin, 0, -0.014, 0.091, 0.009, 0.009, 0.008)
  const smile = curve(ink, [[-0.023, -0.034, 0.085], [0, -0.043, 0.086], [0.023, -0.034, 0.085]], 0.0028)
  const waves = [0, 1].map(() => {
    const material = new THREE.MeshBasicMaterial({ color: 0x25588f, transparent: true, depthWrite: false })
    const wave = mesh(head, new THREE.TorusGeometry(0.132, 0.002, 6, 64), material, 0, -0.126, 0)
    wave.visible = false
    wave.rotation.x = Math.PI / 2
    return { wave, material }
  })
  return (seconds: number, level: number) => {
    const blink = level <= 0.003 ? 1 : Math.min(1, Math.abs(seconds % 4.2 - 3.9) / 0.1)
    for (const eye of eyes) eye.scale.y = 0.014 * Math.max(0.08, blink)
    const intensity = level <= 0.003 ? 0 : Math.min(1, level * 12)
    smile.scale.y = 1 + 0.15 * intensity
    waves.forEach(({ wave, material }, index) => {
      const t = (seconds * 1.6 + index / 2) % 1
      wave.visible = level > 0.003
      wave.scale.setScalar(1 + t * 0.55)
      material.opacity = (1 - t) * (0.35 + intensity * 0.65)
    })
    return level > 0.003 || blink < 1
  }
}

function accessories(scene: THREE.Scene, dark: THREE.Material, alloy: THREE.Material, ivory: THREE.Material) {
  box(scene, weave(0x47494b, 3, 1.5), 0, 0.001, -0.15, 0.7, 0.002, 0.3, 0.001)
  const mouse = group(scene, 0.24, 0, -0.14)
  contact(mouse, 0.072, 0.122, 0.45, true).position.y = 0.0024
  const shell = new THREE.SphereGeometry(1, 36, 24)
  const points = shell.attributes.position
  for (let i = 0; i < points.count; i++) {
    const x = points.getX(i), y = points.getY(i), z = points.getZ(i)
    points.setXYZ(i, 0.031 * x, Math.max(0.002, 0.009 + 0.027 * y * (1 + 0.23 * z)), 0.058 * z)
  }
  shell.computeVertexNormals()
  mesh(mouse, shell, ivory, 0, 0, 0)
  cylinder(mouse, dark, 0, 0.029, -0.024, 0.007, 0.005).rotation.z = Math.PI / 2
  rod(mouse, dark, [0, 0.031, -0.03], [0, 0.023, -0.046], 0.0007)

  const cone = matte(0x47494a, 0.65)
  for (const x of [-0.38, 0.38]) {
    const speaker = group(scene, x, 0, -0.27)
    contact(speaker, 0.107, 0.119, 0.25)
    box(speaker, dark, 0, 0.075, 0, 0.09, 0.15, 0.11, 0.008)
    for (const [y, r] of [[0.052, 0.034], [0.114, 0.015]]) {
      cylinder(speaker, cone, 0, y, 0.055, r, 0.004).rotation.x = Math.PI / 2
      mesh(speaker, new THREE.TorusGeometry(r * 0.83, r * 0.1, 8, 32), dark, 0, y, 0.058)
      mesh(speaker, new THREE.SphereGeometry(r * 0.41, 20, 12), dark, 0, y, 0.057).scale.z = 0.55
    }
  }

  const lamp = group(scene, -0.56, 0, -0.27)
  contact(lamp, 0.164, 0.164, 0.34, true)
  cylinder(lamp, dark, 0, 0.009, 0, 0.072, 0.018, 0.075)
  for (const dz of [-0.008, 0.008]) {
    rod(lamp, dark, [0, 0.02, dz], [-0.095, 0.274, dz], 0.005)
    rod(lamp, dark, [-0.095, 0.274, dz], [0.069, 0.444, 0.064 + dz], 0.005)
  }
  for (const [x, y, z] of [[0, 0.02, 0], [-0.095, 0.274, 0], [0.069, 0.444, 0.064]]) {
    cylinder(lamp, alloy, x, y, z, 0.012, 0.034).rotation.x = Math.PI / 2
  }
  const shade = group(lamp, 0.069, 0.444, 0.064)
  shade.rotation.set(-0.52, 0, 0.26)
  cylinder(shade, dark, 0, -0.043, 0, 0.033, 0.087, 0.076)
  cylinder(shade, new THREE.MeshBasicMaterial({ color: 0xffedce }), 0, -0.087, 0, 0.072, 0.003)
  const bulb = new THREE.PointLight(0xffdfab, 0.052, 0.72)
  bulb.position.set(0, -0.125, 0)
  shade.add(bulb)

  const plant = group(scene, 0.53, 0, -0.26)
  contact(plant, 0.103, 0.103, 0.32, true)
  cylinder(plant, ivory, 0, 0.045, 0, 0.045, 0.09, 0.034)
  cylinder(plant, matte(0x493d30), 0, 0.09, 0, 0.041, 0.001)
  const leaves = [0x47654a, 0x6c8952, 0x587854, 0x799263].map(color => matte(color))
  for (const leaf of leaves) leaf.side = THREE.DoubleSide
  for (let i = 0; i < 19; i++) {
    const height = 0.04 + 0.053 * i / 18
    const length = 0.085 - 0.058 * i / 18
    const leaf = surface(6, 12, (u, v) => {
      const w = 0.016 * Math.sin(Math.PI * v) ** 0.7
      return [(2 * u - 1) * w, height * v + 0.03 * Math.sin(v * Math.PI) - w * Math.abs(u - 0.5), length * v]
    })
    mesh(plant, leaf, leaves[i % 4], 0, 0.089, 0).rotation.y = i * 2.4
  }
}

