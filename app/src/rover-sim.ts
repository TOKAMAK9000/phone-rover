import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import type { RoverPose } from '../shared/protocol.ts'
import { VIRTUAL_CAMERA_VFOV_DEG } from '../shared/sensor.ts'
import type { SpatialAudioEngine } from './spatial-audio.ts'
import {
  clampToSurface, isFloorHeight, isOnDeskPose, resolveSimPose, ROOM_BOUNDS,
  type RoverView, type SimPoseInput, type SimSurface,
} from '../shared/sim.ts'
import { buildDesk, buildHead } from './desk-scene.ts'
import { NORTH_Z } from './bedroom.ts'
import { VIDEO_HEIGHT, VIDEO_WIDTH } from './camera-jpeg.ts'
import { CAMERA_Y, CAMERA_Z, FLOOR_Y, YAW_Y, YAW_Z, roverRootY } from './rover-geometry.ts'

export function simRendererSize(width: number, height: number, dpr = 1): { width: number, height: number } {
  const scale = Math.min(dpr > 0 ? dpr : 1, 1.75)
  return {
    width: Math.max(VIDEO_WIDTH, Math.ceil(width * scale)),
    height: Math.max(VIDEO_HEIGHT, Math.ceil(height * scale)),
  }
}

const WHEEL_RADIUS_M = 0.04059
const HALF_TRACK_M = 0.06495

const DEFAULT_POSE: RoverPose = {
  x_m: 0,
  y_m: 0,
  z_m: 0.05,
  pitch_rad: 0,
  roll_rad: 0,
  fallen: false,
  turn_rad: 0,
  head_deg: 0,
  targetHead_deg: 0,
  leftPwm: 0,
  rightPwm: 0,
  travel_m: 0,
  moving: false,
}

export class RoverSimulator {
  private readonly host: HTMLElement
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene: THREE.Scene
  private readonly camera: THREE.PerspectiveCamera
  private readonly controls: OrbitControls
  private readonly resizeObserver: ResizeObserver

  private roverModel: THREE.Object3D | null = null
  private roverNode = new THREE.Object3D()
  private yawNode = new THREE.Object3D()
  private wheels: Array<THREE.Object3D | null> = []
  private eyes: Array<THREE.Object3D | null> = []
  private envRenderTarget: THREE.WebGLRenderTarget | null = null
  private readonly placeMarker: THREE.Group
  private canPlace = false
  private _placeMode = false
  private onPlace?: (pose: SimPoseInput) => void
  private onPlaceModeChange?: (active: boolean) => void
  private placeDown: { id: number, x: number, y: number } | null = null
  private lastDragSync = 0
  private dragPendingPose: SimPoseInput | null = null
  private userOrbiting = false

  private pose: RoverPose = { ...DEFAULT_POSE }
  private dirty = true
  private autoDistance = 0
  private sized = false
  private lastFrame = 0
  private animating = false
  private ready = false
  private disposed = false
  private active = false
  private rafId = 0

  private readonly desk: ReturnType<typeof buildDesk>
  private readonly animateHead: ReturnType<typeof buildHead>
  private video?: HTMLVideoElement
  private videoUrl?: string
  private readonly head = new THREE.Group()
  private readonly roverCam = new THREE.PerspectiveCamera(VIRTUAL_CAMERA_VFOV_DEG, 9 / 16, 0.03, 10)
  private readonly previewContext: CanvasRenderingContext2D

  constructor(host: HTMLElement, preview: HTMLCanvasElement, private readonly audio: SpatialAudioEngine) {
    this.host = host
    preview.width = VIDEO_WIDTH
    preview.height = VIDEO_HEIGHT
    this.previewContext = preview.getContext('2d', { alpha: false })!
    this.roverCam.position.set(0, CAMERA_Y, CAMERA_Z)
    this.roverCam.rotation.y = Math.PI
    // 加载模型期间也让快照使用真实转轴坐标。
    this.roverNode.add(this.yawNode)
    this.yawNode.position.set(0, YAW_Y, YAW_Z)
    this.yawNode.add(this.roverCam)

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    })
    this.renderer.setSize(VIDEO_WIDTH, VIDEO_HEIGHT, false)
    this.renderer.shadowMap.enabled = true
    this.renderer.shadowMap.autoUpdate = false
    this.renderer.shadowMap.needsUpdate = true

    const canvas = this.renderer.domElement
    canvas.style.width = '100%'
    canvas.style.height = '100%'
    canvas.style.display = 'block'
    host.appendChild(canvas)

    this.scene = new THREE.Scene()
    this.scene.background = new THREE.Color('#f5f5f7')

    const pmrem = new THREE.PMREMGenerator(this.renderer)
    const room = new RoomEnvironment()
    this.envRenderTarget = pmrem.fromScene(room, 0.035, 0.1, 100)
    this.scene.environment = this.envRenderTarget.texture
    this.scene.environmentIntensity = 0.17
    room.dispose()
    pmrem.dispose()

    this.desk = buildDesk(this.scene)
    this.animateHead = buildHead(this.head)
    this.placeMarker = this.buildPlaceMarker()
    this.scene.add(this.placeMarker)
    this.camera = new THREE.PerspectiveCamera(36, 1, 0.02, 24)
    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enablePan = true
    this.controls.screenSpacePanning = false
    this.controls.minDistance = 0.5
    this.controls.maxDistance = 9
    this.controls.minPolarAngle = 0.12
    this.controls.maxPolarAngle = Math.PI * 0.48
    this.controls.addEventListener('change', () => {
      const t = this.controls.target
      t.x = THREE.MathUtils.clamp(t.x, ROOM_BOUNDS.minX, ROOM_BOUNDS.maxX)
      t.y = THREE.MathUtils.clamp(t.y, FLOOR_Y, 1.4)
      t.z = THREE.MathUtils.clamp(t.z, ROOM_BOUNDS.minZ, ROOM_BOUNDS.maxZ)
      this.dirty = true
    })
    this.controls.addEventListener('start', () => {
      this.userOrbiting = true
      this.autoDistance = 0
    })
    this.controls.addEventListener('end', () => {
      this.userOrbiting = false
    })
    this.resetCamera()
    canvas.addEventListener('pointerdown', this.pointerDown, true)
    canvas.addEventListener('pointermove', this.pointerMove)
    canvas.addEventListener('pointerleave', this.pointerLeave)
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      canvas.addEventListener(type, this.endDrag)
    }

    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(host)
    this.scene.add(this.head)
    this.applyPose()
    this.setHeadPosition(0, 0.34, 0.62)
    this.audio.updatePose(this.pose)
  }

  get headPosition(): { x: number, y: number, z: number } {
    const { x, y, z } = this.head.position
    return { x, y, z }
  }

  get headScreen(): { x: number, y: number } {
    const rect = this.renderer.domElement.getBoundingClientRect()
    this.camera.updateMatrixWorld()
    const p = this.head.position.clone().project(this.camera)
    return { x: rect.left + (1 + p.x) * rect.width / 2, y: rect.top + (1 - p.y) * rect.height / 2 }
  }

  get roverScreen(): { x: number, y: number } {
    const rect = this.renderer.domElement.getBoundingClientRect()
    this.camera.updateMatrixWorld()
    const y = (this.pose.fallen ? roverRootY(this.pose) : this.visualGroundY(this.pose.x_m, this.pose.y_m, this.pose.z_m)) + 0.12
    const p = new THREE.Vector3(this.pose.x_m, y, this.pose.z_m).project(this.camera)
    return { x: rect.left + (1 + p.x) * rect.width / 2, y: rect.top + (1 - p.y) * rect.height / 2 }
  }

  get placeMode(): boolean {
    return this._placeMode
  }

  setPlacementHandler(
    canPlace: boolean,
    onPlace: (pose: SimPoseInput) => void,
    onPlaceModeChange?: (active: boolean) => void,
  ): void {
    this.canPlace = canPlace
    this.onPlace = onPlace
    this.onPlaceModeChange = onPlaceModeChange
    if (!canPlace && this._placeMode) this.setPlaceMode(false)
  }

  setPlaceMode(active: boolean): void {
    const next = active && this.canPlace && !this.disposed
    if (this._placeMode === next) return
    this._placeMode = next
    this.placeDown = null
    this.placeMarker.visible = false
    this.renderer.domElement.style.cursor = next ? 'crosshair' : ''
    this.dirty = true
    this.onPlaceModeChange?.(next)
  }

  private buildPlaceMarker(): THREE.Group {
    const marker = new THREE.Group()
    marker.visible = false
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.088, 0.108, 48),
      new THREE.MeshBasicMaterial({
        color: 0x25588f, transparent: true, opacity: 0.82, depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
      }),
    )
    ring.rotation.x = -Math.PI / 2
    ring.layers.set(2)
    const fill = new THREE.Mesh(
      new THREE.CircleGeometry(0.088, 48),
      new THREE.MeshBasicMaterial({
        color: 0x25588f, transparent: true, opacity: 0.14, depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
      }),
    )
    fill.rotation.x = -Math.PI / 2
    fill.layers.set(2)
    marker.add(fill, ring)
    return marker
  }

  private visualGroundY(x_m: number, y_m: number, z_m: number): number {
    // 地毯厚 4mm，位于 x∈[-0.25, 1.60], z∈[1.32, 3.57]，贴合地毯顶面避免阴影穿插。
    if (Math.abs(y_m - FLOOR_Y) < 0.005 && x_m >= -0.25 && x_m <= 1.60 && z_m >= 1.32 && z_m <= 3.57) {
      return FLOOR_Y + 0.0042
    }
    return y_m
  }

  setHeadPosition(x: number, y: number, z: number): void {
    if (this.disposed || ![x, y, z].every(Number.isFinite)) return
    const p = this.head.position
    p.set(THREE.MathUtils.clamp(x, -1.6, 1.6), THREE.MathUtils.clamp(y, 0.18, 0.72), THREE.MathUtils.clamp(z, -1.6, 1.6))
    this.audio.setHeadPosition(p.x, p.y, p.z)
    this.faceRover()
    if (this.dragId === null) this.fitHead()
    this.dirty = true
  }

  get mediaKind(): 'idle' | 'file' { return this.video ? 'file' : 'idle' }
  get videoPlaying(): boolean { return !!this.video && !this.video.paused && !this.video.ended }

  async playFile(file: File): Promise<void> {
    if (this.disposed) return
    if (!file.type.startsWith('video/')) throw new Error('请选择视频文件')
    return this.playVideo(URL.createObjectURL(file), true)
  }

  async loadMonitorVideo(url: string): Promise<void> {
    const source = new URL(url, location.href)
    if (!['http:', 'https:', 'blob:'].includes(source.protocol) || source.origin !== location.origin ||
        source.username || source.password) {
      throw new Error('只支持同源视频')
    }
    return this.playVideo(source.href, false)
  }

  private async playVideo(url: string, owned: boolean): Promise<void> {
    if (this.disposed) return
    this.stopMedia()
    const video = this.video = document.createElement('video')
    if (owned) this.videoUrl = url
    try {
      video.muted = true
      video.defaultMuted = true
      video.volume = 0
      video.playsInline = true
      video.loop = true
      video.crossOrigin = 'anonymous'
      video.src = url
      await video.play()
      if (video !== this.video) return
      if (!video.videoWidth || !video.videoHeight) throw new Error('文件中没有可播放的视频画面')
      const texture = new THREE.VideoTexture(video)
      texture.colorSpace = THREE.SRGBColorSpace
      texture.needsUpdate = true
      const surface = this.desk.video
      const ratio = (video.videoWidth / video.videoHeight) / (16 / 9)
      surface.scale.set(Math.min(1, ratio), Math.min(1, 1 / ratio), 1)
      surface.material.map = texture
      surface.material.needsUpdate = true
      surface.visible = true
      this.dirty = true
    } catch (error) {
      if (video !== this.video) return
      this.stopMedia()
      throw error
    }
  }

  async togglePlayback(): Promise<void> {
    const video = this.video
    if (!video) return
    this.dirty = true
    if (this.videoPlaying) video.pause()
    else await video.play()
  }

  stopMedia(): void {
    const video = this.video
    this.video = undefined
    if (video) {
      video.pause()
      video.removeAttribute('src')
      video.load()
    }
    if (this.videoUrl) URL.revokeObjectURL(this.videoUrl)
    this.videoUrl = undefined
    const surface = this.desk.video
    surface.material.map?.dispose()
    surface.material.map = null
    surface.visible = false
    this.dirty = true
  }

  getRoverView(): RoverView {
    const camera = this.roverCam
    camera.updateWorldMatrix(true, false)
    const origin = new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld)
    const local = this.head.position.clone().applyMatrix4(camera.matrixWorldInverse)
    const frustum = new THREE.Frustum().setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
    )
    const { display, top, monitor, cup, occluders } = this.desk
    for (const object of [display, top, monitor, cup, ...occluders]) object.updateWorldMatrix(true, false)
    const screen = new THREE.Box3().setFromObject(display)
    const blockers = [top, monitor, cup, ...occluders].map(obj => new THREE.Box3().setFromObject(obj, true))
    const head = new THREE.Sphere(this.head.position, 0.115)
    const ray = new THREE.Ray(origin)
    const hit = new THREE.Vector3()

    // 视锥粗筛后采样目标表面，避免中心点刚出画面或被遮挡时直接判定整个物体不可见。
    function visible(bounds: THREE.Box3, self: number) {
      if (!frustum.intersectsBox(bounds)) return false
      const point = new THREE.Vector3()
      function pointVisible() {
        if (!frustum.containsPoint(point)) return false
        const distance = origin.distanceTo(point) - 0.001
        ray.direction.subVectors(point, origin).normalize()
        if (self !== -1 && ray.intersectSphere(head, hit) && origin.distanceTo(hit) < distance) return false
        return !blockers.some((box, i) => i !== self && ray.intersectBox(box, hit) && origin.distanceTo(hit) < distance)
      }
      const fractions = [0.5, 0.04, 0.96, 0.25, 0.75]
      for (const u of fractions) for (const v of fractions) {
        for (const w of self === 1 ? [0] : [0.5, 0.1, 0.9]) {
          point.set(u, v, w).multiply(bounds.getSize(hit)).add(bounds.min)
          if (self === -1 && !head.containsPoint(point)) continue
          if (pointVisible()) return true
        }
      }
      // 贴近屏幕时，整个视口可能落在固定采样点之间。反投射视口网格补查交点。
      if (self === 1) {
        for (const u of fractions) for (const v of fractions) {
          ray.direction.set(2 * u - 1, 2 * v - 1, 0).unproject(camera).sub(origin).normalize()
          if (ray.intersectBox(bounds, point) && pointVisible()) return true
        }
      }
      return false
    }
    return {
      userHeadVisible: visible(head.getBoundingBox(new THREE.Box3()), -1),
      monitorVisible: origin.z > screen.max.z && visible(screen, 1),
      mugVisible: visible(blockers[2], 2),
      headDistance_m: local.length(),
      // Three.js 相机局部前方为 -Z，左方为 -X。
      headBearing_deg: THREE.MathUtils.radToDeg(Math.atan2(-local.x, -local.z)),
    }
  }

  getCameraCanvas(): HTMLCanvasElement | null {
    if (!this.ready || this.disposed) return null
    if (!this.active) this.animateHead(performance.now() / 1000, this.audio.headLevel)
    this.renderPreview()
    if (this.active) this.renderOrbit()
    return this.previewContext.canvas
  }

  get isReady(): boolean {
    return this.ready
  }

  setActive(active: boolean): void {
    if (this.disposed || this.active === active) return
    this.active = active
    if (!active) {
      this.endDrag()
      this.setPlaceMode(false)
      cancelAnimationFrame(this.rafId)
      return
    }
    this.resize()
    this.animate()
  }

  async load(url = '/assets/Phone_Rover.glb'): Promise<void> {
    const loader = new GLTFLoader()
    const gltf = await loader.loadAsync(url)
    if (this.disposed) return

    const model = gltf.scene
    model.traverse(obj => {
      if (!(obj instanceof THREE.Mesh)) return
      // 手机前摄不重复渲染车身网格。
      obj.layers.set(2)
      const mat = obj.material
      if (mat instanceof THREE.MeshStandardMaterial) {
        if (mat.name === 'display') {
          mat.color.set('#14181c')
          mat.roughness = 0.42
          mat.envMapIntensity = 0.14
        } else if (mat.name === 'chassis') {
          mat.color.set('#3f4448')
          mat.metalness = 0.55
          mat.roughness = 0.45
        } else if (mat.name === 'tire') {
          mat.color.set('#1c1d1f')
          mat.roughness = 0.9
          mat.envMapIntensity = 0.3
        } else if (mat.name === 'plate') {
          mat.color.set('#b2b8bc')
          mat.roughness = 0.65
        }
      }
    })

    const rover = model.getObjectByName('rover')
    const yaw = model.getObjectByName('yaw')
    if (!rover || !yaw) throw new Error('模型缺少车身或手机转轴')
    this.camera.layers.enable(2)
    this.scene.add(model)
    this.roverModel = model
    this.roverNode = rover
    this.yawNode = yaw
    this.yawNode.add(this.roverCam)
    this.wheels = [0, 1, 2, 3].map(i => model.getObjectByName(`wheel${i}`) ?? null)
    this.eyes = [model.getObjectByName('eye_0') ?? null, model.getObjectByName('eye_1') ?? null]

    this.applyPose()
    this.ready = true
  }

  forcePose(pose: RoverPose): void {
    this.dragPendingPose = null
    this.pose = { ...pose }
    this.audio.updatePose(this.pose)
    this.applyPose()
  }

  updatePose(pose: RoverPose, poseReset = false): void {
    if (this.dragTarget === 'rover') return
    const jumped = poseReset && Math.hypot(this.pose.x_m - pose.x_m, this.pose.z_m - pose.z_m) > 0.35
    const reframe = this.pose.fallen !== pose.fallen || Math.abs(this.pose.y_m - pose.y_m) > 0.02 ||
      this.pose.fallEdge !== pose.fallEdge || jumped
    const changed = (Object.keys(this.pose) as (keyof RoverPose)[]).some(k => this.pose[k] !== pose[k])
    this.pose = { ...pose }
    this.audio.updatePose(this.pose)
    if (changed) this.applyPose()
    if (reframe) this.resetCamera()
    else if (changed && !pose.fallen && !isOnDeskPose(pose)) this.followRoverIfNearEdge()
  }

  /** 非桌面行驶接近或离开视口边缘时温和跟焦，保持用户当前观察角度且不打断手动环绕。 */
  private followRoverIfNearEdge(): void {
    if (!this.active || !this.sized || this.userOrbiting || this.dragTarget !== null) return
    const p = this.pose
    const groundY = this.visualGroundY(p.x_m, p.y_m, p.z_m)
    const focus = new THREE.Vector3(p.x_m, groundY + 0.16, p.z_m)
    this.camera.updateMatrixWorld()
    const ndc = focus.clone().project(this.camera)
    if (Math.abs(ndc.x) <= 0.56 && Math.abs(ndc.y) <= 0.50 && ndc.z >= -1 && ndc.z <= 1) return
    const outside = Math.abs(ndc.x) > 0.85 || Math.abs(ndc.y) > 0.80 || ndc.z < -1 || ndc.z > 1
    const factor = outside ? 0.35 : 0.18
    const shift = focus.sub(this.controls.target).multiplyScalar(factor)
    const nextTarget = this.controls.target.clone().add(shift)
    nextTarget.x = THREE.MathUtils.clamp(nextTarget.x, ROOM_BOUNDS.minX, ROOM_BOUNDS.maxX)
    nextTarget.y = THREE.MathUtils.clamp(nextTarget.y, FLOOR_Y, 1.4)
    nextTarget.z = THREE.MathUtils.clamp(nextTarget.z, ROOM_BOUNDS.minZ, ROOM_BOUNDS.maxZ)
    const applied = nextTarget.clone().sub(this.controls.target)
    this.controls.target.copy(nextTarget)
    this.camera.position.add(applied)
    this.controls.update()
    this.dirty = true
  }

  private readonly pointer = new THREE.Raycaster()
  private readonly dragPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0))
  private readonly dragOffset = new THREE.Vector3()
  private dragId: number | null = null
  private dragTarget: 'head' | 'rover' | null = null
  private dragSurface: SimSurface = 'desk'
  private dragY = 0

  private setRay(event: PointerEvent): void {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const point = new THREE.Vector2(2 * (event.clientX - rect.left) / rect.width - 1,
      1 - 2 * (event.clientY - rect.top) / rect.height)
    this.camera.updateMatrixWorld()
    this.pointer.setFromCamera(point, this.camera)
  }

  private hitDistance(center: THREE.Vector3, radius: number): number | null {
    const hit = this.pointer.ray.intersectSphere(new THREE.Sphere(center, radius), new THREE.Vector3())
    return hit ? hit.distanceTo(this.pointer.ray.origin) : null
  }

  private pickDragTarget(event: PointerEvent): 'head' | 'rover' | null {
    this.setRay(event)
    const headDist = this.hitDistance(this.head.position, 0.14)
    let roverDist: number | null = null
    if (this.canPlace) {
      const groundY = this.pose.fallen ? roverRootY(this.pose) : this.visualGroundY(this.pose.x_m, this.pose.y_m, this.pose.z_m)
      roverDist = this.hitDistance(new THREE.Vector3(this.pose.x_m, groundY + 0.13, this.pose.z_m), 0.16)
    }
    if (headDist !== null && roverDist !== null) return headDist <= roverDist ? 'head' : 'rover'
    return headDist !== null ? 'head' : roverDist !== null ? 'rover' : null
  }

  private isPlaceExcluded(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj
    while (cur) {
      if (!cur.visible) return true
      if (cur === this.roverModel || cur === this.roverNode || cur === this.head ||
          cur === this.placeMarker || cur === this.desk.shadow || cur === this.desk.wheels) return true
      cur = cur.parent
    }
    if (obj instanceof THREE.Mesh) {
      const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material
      if (mat && mat.transparent && !mat.depthWrite) return true
    }
    return false
  }

  private pickSurface(event: PointerEvent): SimPoseInput | null {
    this.setRay(event)
    const hits = this.pointer.intersectObjects(this.scene.children, true)
    const normalMatrix = new THREE.Matrix3()
    const worldNormal = new THREE.Vector3()
    for (const hit of hits) {
      if (!(hit.object instanceof THREE.Mesh) || this.isPlaceExcluded(hit.object)) continue
      if (!hit.face) return null
      hit.object.updateWorldMatrix(true, false)
      worldNormal.copy(hit.face.normal).applyMatrix3(normalMatrix.getNormalMatrix(hit.object.matrixWorld)).normalize()
      if (worldNormal.dot(this.pointer.ray.direction) > 0) worldNormal.negate()
      // 首个可见实体不是水平顶面（如墙面或柜体侧面），则停止穿透。
      if (worldNormal.y < 0.78) return null
      const x_m = Math.round(hit.point.x * 10000) / 10000
      const z_m = Math.round(hit.point.z * 10000) / 10000
      let y_m: number
      let surface: SimSurface
      if (isFloorHeight(hit.point.y)) {
        y_m = FLOOR_Y
        surface = 'floor'
      } else if (Math.abs(hit.point.y) <= 0.015 && Math.abs(x_m) <= 0.8 && Math.abs(z_m) <= 0.4) {
        y_m = 0
        surface = 'desk'
      } else {
        y_m = Math.round(hit.point.y * 10000) / 10000
        surface = 'custom'
      }
      const resolved = resolveSimPose({
        x_m, y_m, z_m, turn_rad: this.pose.turn_rad, head_deg: this.pose.head_deg, surface,
      })
      if (!resolved) return null
      return resolved
    }
    return null
  }

  private emitRoverPlace(force: boolean): void {
    const pose = this.dragPendingPose
    if (!pose || !this.onPlace) return
    const now = performance.now()
    if (!force && now - this.lastDragSync < 120) return
    this.lastDragSync = now
    this.dragPendingPose = null
    this.onPlace(pose)
  }

  private readonly pointerLeave = (): void => {
    if (this._placeMode && this.placeMarker.visible) {
      this.placeMarker.visible = false
      this.dirty = true
    }
  }

  private readonly pointerDown = (event: PointerEvent): void => {
    if (!event.isPrimary || event.button !== 0) return
    if (this._placeMode) {
      this.placeDown = { id: event.pointerId, x: event.clientX, y: event.clientY }
      return
    }
    if (this.dragId !== null) return
    const target = this.pickDragTarget(event)
    if (!target) return
    if (target === 'head') {
      this.dragPlane.constant = -this.head.position.y
      if (!this.pointer.ray.intersectPlane(this.dragPlane, this.dragOffset)) return
      this.dragOffset.sub(this.head.position)
    } else {
      const y = this.pose.fallen ? FLOOR_Y : this.pose.y_m
      this.dragY = y
      this.dragSurface = isOnDeskPose(this.pose) ? 'desk' : isFloorHeight(y) ? 'floor' : 'custom'
      this.dragPlane.constant = -y
      if (!this.pointer.ray.intersectPlane(this.dragPlane, this.dragOffset)) return
      this.dragOffset.sub(new THREE.Vector3(this.pose.x_m, y, this.pose.z_m))
    }
    this.dragTarget = target
    this.dragId = event.pointerId
    this.controls.enabled = false
    const canvas = this.renderer.domElement
    canvas.style.cursor = 'grabbing'
    canvas.setPointerCapture(event.pointerId)
    event.stopImmediatePropagation()
    event.preventDefault()
  }

  private readonly pointerMove = (event: PointerEvent): void => {
    if (!event.isPrimary) return
    if (this._placeMode) {
      const target = this.pickSurface(event)
      if (target) {
        const y = this.visualGroundY(target.x_m, target.y_m ?? 0, target.z_m)
        this.placeMarker.position.set(target.x_m, y + 0.004, target.z_m)
        this.placeMarker.visible = true
        this.renderer.domElement.style.cursor = 'crosshair'
      } else {
        this.placeMarker.visible = false
        this.renderer.domElement.style.cursor = 'default'
      }
      this.dirty = true
      return
    }
    if (this.dragId === null) {
      this.renderer.domElement.style.cursor = this.pickDragTarget(event) ? 'grab' : ''
      return
    }
    if (this.dragId !== event.pointerId) return
    this.setRay(event)
    const point = this.pointer.ray.intersectPlane(this.dragPlane, new THREE.Vector3())
    if (!point) return
    point.sub(this.dragOffset)
    if (this.dragTarget === 'head') {
      this.setHeadPosition(point.x, this.head.position.y, point.z)
    } else if (this.dragTarget === 'rover') {
      const clamped = clampToSurface(point.x, point.z, this.dragY, this.dragSurface, this.pose.x_m, this.pose.z_m)
      const { x_m, z_m } = clamped
      this.pose = {
        ...this.pose,
        x_m,
        y_m: this.dragY,
        z_m,
        fallen: false,
        fallEdge: undefined,
        pitch_rad: 0,
        roll_rad: 0,
      }
      this.audio.updatePose(this.pose)
      this.applyPose()
      this.dragPendingPose = {
        x_m, y_m: this.dragY, z_m,
        turn_rad: this.pose.turn_rad, head_deg: this.pose.head_deg, surface: this.dragSurface,
      }
      this.emitRoverPlace(false)
    }
  }

  private readonly endDrag = (event?: PointerEvent): void => {
    if (this._placeMode && event && event.type === 'pointerup' && this.placeDown && this.placeDown.id === event.pointerId) {
      const moved = Math.hypot(event.clientX - this.placeDown.x, event.clientY - this.placeDown.y)
      this.placeDown = null
      if (moved < 6) {
        const target = this.pickSurface(event)
        if (target) {
          this.setPlaceMode(false)
          this.onPlace?.(target)
        }
      }
      return
    }
    if (event && this.placeDown?.id === event.pointerId) this.placeDown = null
    if (this.dragId === null || (event && this.dragId !== event.pointerId)) return
    const wasRover = this.dragTarget === 'rover'
    const pendingPose = this.dragPendingPose
    const canvas = this.renderer.domElement
    if (canvas.hasPointerCapture(this.dragId)) canvas.releasePointerCapture(this.dragId)
    this.dragId = null
    this.dragTarget = null
    this.dragPendingPose = null
    this.controls.enabled = true
    canvas.style.cursor = ''
    if (wasRover && pendingPose) this.onPlace?.(pendingPose)
  }

  /** 只在预设、高度和布局变化时把头部纳入画面。拖拽、环绕时不追着指针移动。 */
  private fitHead(): void {
    if (!this.active || !this.sized || this.pose.fallen || !isOnDeskPose(this.pose)) return
    const rect = this.host.getBoundingClientRect()
    if (rect.width < 2 || rect.height < 2) return
    const centerY = rect.top + rect.height / 2
    const local = this.camera.worldToLocal(this.head.position.clone())
    const radius = 0.17
    const margin = rect.width < 500 ? 8 : 20
    let availableY = rect.height / 2 - margin
    const overlays = this.host.parentElement?.querySelectorAll('.viewfinder, .sim-actions, .rover-place-controls, .head-controls')
    overlays?.forEach(element => {
      const box = element.getBoundingClientRect()
      if (box.bottom <= rect.top || box.top >= rect.bottom) return
      if (local.y >= 0 && box.bottom < centerY && (local.x > 0 ? box.right > rect.left + rect.width / 2 :
        box.left < rect.left + rect.width / 2)) availableY = Math.min(availableY, centerY - box.bottom - margin)
      if (local.y < 0 && box.top > centerY) availableY = Math.min(availableY, box.top - centerY - margin)
    })
    const focal = rect.height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)))
    const depth = radius + focal * Math.max((Math.abs(local.x) + radius) / (rect.width / 2 - margin),
      (Math.abs(local.y) + radius) / Math.max(availableY, rect.height * 0.22))
    const offset = Math.max(0, depth + local.z + this.autoDistance)
    const direction = this.camera.getWorldDirection(new THREE.Vector3())
    this.camera.position.addScaledVector(direction, this.autoDistance - offset)
    this.autoDistance = offset
    this.controls.update()
  }

  resetCamera(): void {
    const { x_m, z_m, fallen, fallEdge, y_m } = this.pose
    const wide = this.camera.aspect > 1.25
    const target = this.controls.target
    if (!fallen && !isOnDeskPose(this.pose)) {
      const groundY = this.visualGroundY(x_m, y_m, z_m)
      target.set(x_m, groundY + 0.16, z_m)
      const dx = -x_m
      const dz = 1.35 - z_m
      const r = Math.hypot(dx, dz)
      const dir = r < 0.85
        ? new THREE.Vector3(-0.42, wide ? 0.66 : 0.78, 0.88).normalize()
        : new THREE.Vector3(dx / r, wide ? 0.68 : 0.82, dz / r).normalize()
      const dist = Math.max(this.host.clientWidth < 500 ? 1.85 : 2.05, 2.35 / this.camera.aspect)
      this.camera.position.copy(dir).multiplyScalar(dist).add(target)
      this.controls.update()
      this.autoDistance = 0
      this.dirty = true
      return
    }
    const distance = Math.max(this.host.clientWidth < 500 ? 2.12 : 2.62, 3.04 / this.camera.aspect)
    target.set(0, wide ? 0.045 : 0.008, 0)
    const direction = new THREE.Vector3(-0.56, wide ? 0.72 : 0.89, 0.88).normalize()
    this.camera.position.copy(direction).multiplyScalar(distance).add(target)
    if (fallen) {
      const amount = Math.min(1, Math.abs(y_m / FLOOR_Y))
      const side = fallEdge === 'front' ? 0 : fallEdge === 'back' ? Math.PI :
        fallEdge === 'left' ? Math.PI / 2 : -Math.PI / 2
      const edge = new THREE.Vector3(x_m, FLOOR_Y + 0.18, z_m)
      const offset = new THREE.Vector3(-0.56, 0.52, 1).normalize().multiplyScalar(distance * 0.64)
      offset.applyAxisAngle(new THREE.Vector3(0, 1, 0), side)
      target.lerp(edge, amount)
      this.camera.position.lerp(edge.add(offset), amount)
    }
    this.controls.update()
    this.autoDistance = 0
    this.fitHead()
    this.dirty = true
  }

  resize(): void {
    if (!this.active) return
    const width = this.host.clientWidth
    const height = this.host.clientHeight
    if (width < 2 || height < 2) return
    const changed = this.camera.aspect !== width / height || !this.sized
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
    // 主视图与预览共用 WebGL 上下文，按轴保底 720p，避免窄屏按比例放大导致画布过大。
    const size = simRendererSize(width, height, window.devicePixelRatio || 1)
    this.renderer.setSize(size.width, size.height, false)
    this.sized = true
    if (changed) this.resetCamera()
    this.dirty = true
  }

  destroy(): void {
    if (this.disposed) return
    this.setActive(false)
    this.disposed = true
    this.stopMedia()
    this.resizeObserver.disconnect()
    this.controls.dispose()
    const canvas = this.renderer.domElement
    canvas.removeEventListener('pointerdown', this.pointerDown, true)
    canvas.removeEventListener('pointermove', this.pointerMove)
    canvas.removeEventListener('pointerleave', this.pointerLeave)
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) {
      canvas.removeEventListener(type, this.endDrag)
    }
    canvas.remove()
    this.scene.traverse(obj => {
      if (obj instanceof THREE.DirectionalLight) obj.shadow.dispose()
      if (!(obj instanceof THREE.Mesh)) return
      obj.geometry.dispose()
      const materials = Array.isArray(obj.material) ? obj.material : [obj.material]
      for (const material of materials) {
        material.map?.dispose()
        material.dispose()
      }
      if (obj instanceof THREE.InstancedMesh) obj.dispose()
    })
    this.envRenderTarget?.dispose()
    this.renderer.dispose()
  }

  private faceRover(): void {
    this.head.lookAt(this.roverCam.getWorldPosition(new THREE.Vector3()))
  }

  private applyPose(): void {
    const p = this.pose
    this.dirty = true
    const groundY = p.fallen ? FLOOR_Y : this.visualGroundY(p.x_m, p.y_m, p.z_m)
    const { shadow, wheels } = this.desk
    wheels.visible = !p.fallen
    wheels.position.set(p.x_m, groundY, p.z_m)
    wheels.rotation.y = p.turn_rad
    shadow.position.set(p.x_m, groundY + 0.0007, p.z_m)
    shadow.rotation.order = 'YXZ'
    shadow.rotation.y = p.turn_rad
    shadow.material.opacity = p.fallen ? 0.24 * (p.y_m / FLOOR_Y) : 0.26

    this.roverNode.position.set(p.x_m, p.fallen ? roverRootY(p) : groundY, p.z_m)
    this.roverNode.rotation.set(p.pitch_rad, p.turn_rad, p.roll_rad, 'YXZ')
    this.yawNode.rotation.y = THREE.MathUtils.degToRad(p.head_deg)
    // 后沿只有 12 cm 余量。保留原有倾覆轨迹，镜头近裁面始终留在室内。
    this.roverCam.position.set(0, CAMERA_Y, CAMERA_Z)
    if (p.fallen) {
      const lens = this.roverCam.getWorldPosition(new THREE.Vector3())
      if (lens.z < NORTH_Z + 0.055) {
        lens.z = NORTH_Z + 0.055
        this.roverCam.position.copy(this.yawNode.worldToLocal(lens))
      }
    }
    this.faceRover()
    for (let i = 0; i < this.wheels.length; i++) {
      const wheel = this.wheels[i]
      if (!wheel) continue
      const sign = i >= 2 ? 1 : -1
      wheel.rotation.x = (p.travel_m + p.turn_rad * HALF_TRACK_M * sign) / WHEEL_RADIUS_M
    }
  }

  private renderPreview(): void {
    const renderer = this.renderer
    const surface = renderer.domElement
    renderer.setViewport(0, 0, VIDEO_WIDTH, VIDEO_HEIGHT)
    this.desk.setViewCamera(null)
    renderer.render(this.scene, this.roverCam)
    this.previewContext.drawImage(
      surface,
      0, surface.height - VIDEO_HEIGHT, VIDEO_WIDTH, VIDEO_HEIGHT,
      0, 0, VIDEO_WIDTH, VIDEO_HEIGHT,
    )
    renderer.setViewport(0, 0, surface.width, surface.height)
  }

  private renderOrbit(): void {
    this.desk.setViewCamera(this.camera, this.controls.target)
    this.renderer.render(this.scene, this.camera)
  }

  private readonly animate = (): void => {
    if (this.disposed || !this.active) return
    this.rafId = requestAnimationFrame(this.animate)
    const now = performance.now()
    if (!this.sized || now - this.lastFrame < 30) return
    const seconds = now / 1000
    const eyeScale = this.pose.moving ? Math.min(1, Math.max(0.08, Math.abs(seconds % 4.6 - 4.48) / 0.1)) : 1
    const moving = this.animateHead(seconds, this.audio.headLevel) || eyeScale < 1
    if (!this.dirty && !this.videoPlaying && !moving && !this.animating) return
    this.animating = moving
    this.dirty = false
    this.lastFrame = now
    for (const eye of this.eyes) {
      if (eye) eye.scale.y = eyeScale
    }
    if (this.ready) this.renderPreview()
    this.renderOrbit()
  }
}
