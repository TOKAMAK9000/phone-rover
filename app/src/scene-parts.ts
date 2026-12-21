import * as THREE from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'

export const matte = (color: number, roughness = 0.76, metalness = 0) =>
  new THREE.MeshStandardMaterial({ color, roughness, metalness })

export function mesh<M extends THREE.Material>(parent: THREE.Object3D, geometry: THREE.BufferGeometry, material: M,
    x: number, y: number, z: number) {
  const object = new THREE.Mesh(geometry, material)
  object.position.set(x, y, z)
  parent.add(object)
  return object
}

export function box(parent: THREE.Object3D, material: THREE.Material, x: number, y: number, z: number,
    w: number, h: number, d: number, r = 0.004) {
  return mesh(parent, r ? new RoundedBoxGeometry(w, h, d, 1, r) : new THREE.BoxGeometry(w, h, d), material, x, y, z)
}

export function group(parent: THREE.Object3D, x: number, y: number, z: number, yaw = 0) {
  const object = new THREE.Group()
  parent.add(object)
  object.position.set(x, y, z)
  object.rotation.y = yaw
  return object
}

export function cylinder(parent: THREE.Object3D, material: THREE.Material, x: number, y: number, z: number,
    radius: number, height: number, bottom = radius) {
  return mesh(parent, new THREE.CylinderGeometry(radius, bottom, height, 32), material, x, y, z)
}

type Point = [number, number, number]

export function rod(parent: THREE.Object3D, material: THREE.Material, a: Point, b: Point, radius: number) {
  const axis = new THREE.Vector3(...b).sub(new THREE.Vector3(...a))
  const obj = mesh(parent, new THREE.CylinderGeometry(radius, radius, axis.length(), 12), material, 0, 0, 0)
  obj.position.set(...a).addScaledVector(axis, 0.5)
  obj.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), axis.normalize())
  return obj
}

// 由规则网格生成软装曲面。参数范围均为 [0, 1]。
export function surface(cols: number, rows: number, sample: (u: number, v: number) => Point) {
  const geo = new THREE.PlaneGeometry(1, 1, cols, rows)
  const { uv, position } = geo.attributes
  for (let i = 0; i < uv.count; i++) position.setXYZ(i, ...sample(uv.getX(i), uv.getY(i)))
  geo.computeVertexNormals()
  return geo
}

// 物件下方的软接触阴影。小车移动只需平移阴影，不用重复绘制整车深度图。
export function contact(parent: THREE.Object3D, width: number, depth: number, alpha: number, round = false) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 128
  const ctx = canvas.getContext('2d')!
  ctx.shadowOffsetX = 160
  ctx.shadowColor = '#000'
  ctx.shadowBlur = 26
  ctx.beginPath()
  ctx.roundRect(-132, 28, 72, 72, round ? 36 : 8)
  ctx.fill()
  const material = new THREE.MeshBasicMaterial({
    map: new THREE.CanvasTexture(canvas), transparent: true, opacity: alpha, depthWrite: false,
    color: 0x2b2724, toneMapped: false,
  })
  const plane = mesh(parent, new THREE.PlaneGeometry(width * 1.8, depth * 1.8), material, 0, 0.0005, 0)
  plane.rotation.x = -Math.PI / 2
  return plane
}

