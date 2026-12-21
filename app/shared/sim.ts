export type RoverView = {
  userHeadVisible: boolean
  monitorVisible: boolean
  mugVisible: boolean
  headDistance_m: number
  headBearing_deg: number
}

export type SimTraceEvent = {
  type: string
  timestamp_ms: number
  [key: string]: unknown
}

export const SIM_TRACE_LIMIT = 2000

// 视频和字幕可能迟到。按采集或开口时间插入，同一时间保持到达顺序。
export function appendTrace(events: SimTraceEvent[], event: SimTraceEvent) {
  let index = events.length
  while (index > 0 && events[index - 1].timestamp_ms > event.timestamp_ms) index--
  events.splice(index, 0, event)
  if (events.length > SIM_TRACE_LIMIT) events.shift()
}

export type SimSurface = 'desk' | 'floor' | 'custom'

export type SimPoseInput = {
  x_m: number
  y_m?: number
  z_m: number
  turn_rad: number
  head_deg?: number
  surface?: SimSurface
}

export type ResolvedSimPose = {
  x_m: number
  y_m: number
  z_m: number
  turn_rad: number
  head_deg: number
  surface: SimSurface
}

export type Rect2D = {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

export const FLOOR_Y = -0.74
export const DESK_BOUNDS = { halfWidth: 0.80, halfDepth: 0.40, height: 0.74 } as const
// 底座两侧也算禁入，略留浮点余量。
export const DESK_STAND = { halfWidth: 0.15 + Number.EPSILON, front: -0.18 } as const

// 卧室四面墙内侧留出车身半径与踢脚线余量（墙面位于 x=±1.90，z=-0.52..3.68，层高 1.96）。
export const ROOM_BOUNDS = {
  minX: -1.78,
  maxX: 1.78,
  minZ: -0.40,
  maxZ: 3.56,
  minY: FLOOR_Y,
  maxY: 1.55,
} as const

// 地面主要落地家具占位（含车身半径余量），避免穿模进入书桌下方、椅子底座、床体、床头柜、书架和衣柜。
export const FLOOR_OBSTACLES: readonly Rect2D[] = [
  // 书桌下方与桌腿区域
  { minX: -0.80, maxX: 0.80, minZ: -0.52, maxZ: 0.42 },
  // 办公椅五星脚底座
  { minX: -0.38, maxX: 0.38, minZ: 0.30, maxZ: 1.02 },
  // 床体
  { minX: 0.18, maxX: 1.90, minZ: 1.50, maxZ: 3.68 },
  // 床头柜
  { minX: -0.39, maxX: 0.27, minZ: 3.14, maxZ: 3.68 },
  // 东侧书架
  { minX: 1.48, maxX: 1.90, minZ: -0.52, maxZ: 0.42 },
  // 西侧衣柜
  { minX: -1.90, maxX: -1.22, minZ: 1.88, maxZ: 3.24 },
]

// 非桌面、非地面的真实可承载家具顶面（内缩车身半宽并避开枕头与边缘垂坠区，防止车轮悬空或穿插）。
export const CUSTOM_SURFACES: ReadonlyArray<{ id: 'bed' | 'nightstand' | 'chair', yMin: number, yMax: number, bounds: Rect2D }> = [
  // 床面平顶有效区（避开床头枕头区 z>3.02 与四周被褥下垂边）
  { id: 'bed', yMin: -0.22, yMax: -0.06, bounds: { minX: 0.48, maxX: 1.54, minZ: 1.82, maxZ: 3.02 } },
  // 床头柜顶面（内缩防车轮悬空）
  { id: 'nightstand', yMin: -0.23, yMax: -0.20, bounds: { minX: -0.20, maxX: 0.08, minZ: 3.33, maxZ: 3.55 } },
  // 办公椅坐垫有效区（避开靠背与扶手）
  { id: 'chair', yMin: -0.30, yMax: -0.26, bounds: { minX: -0.15, maxX: 0.15, minZ: 0.52, maxZ: 0.78 } },
]

export const DESK_PRESET_POSE: SimPoseInput = {
  x_m: 0,
  y_m: 0,
  z_m: 0.05,
  turn_rad: 0,
  head_deg: 0,
  surface: 'desk',
}

export const FLOOR_PRESET_POSE: SimPoseInput = {
  x_m: -0.55,
  y_m: FLOOR_Y,
  z_m: 1.25,
  turn_rad: 0,
  head_deg: 0,
  surface: 'floor',
}

const SIM_POSE_KEYS = ['x_m', 'y_m', 'z_m', 'turn_rad', 'head_deg', 'surface']
// 拖拽贴边推离禁区时留出的安全余量，避免浮点舍入撞到后端校验边界。
const DRAG_CLEARANCE_M = 0.002

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

export function isInsideRect(x: number, z: number, rect: Rect2D): boolean {
  return x > rect.minX && x < rect.maxX && z > rect.minZ && z < rect.maxZ
}

export function isOnDeskPose(pose: { x_m: number, y_m: number, z_m: number }): boolean {
  return Math.abs(pose.y_m) <= 0.01 &&
    Math.abs(pose.x_m) <= DESK_BOUNDS.halfWidth &&
    Math.abs(pose.z_m) <= DESK_BOUNDS.halfDepth
}

export function isFloorHeight(y_m: number): boolean {
  return y_m >= FLOOR_Y - 0.005 && y_m <= FLOOR_Y + 0.03
}

function inRoomXZ(x: number, z: number): boolean {
  return x >= ROOM_BOUNDS.minX && x <= ROOM_BOUNDS.maxX && z >= ROOM_BOUNDS.minZ && z <= ROOM_BOUNDS.maxZ
}

function validOnDesk(x: number, z: number): boolean {
  return Math.abs(x) <= DESK_BOUNDS.halfWidth && Math.abs(z) <= DESK_BOUNDS.halfDepth &&
    !(Math.abs(x) < DESK_STAND.halfWidth && z < DESK_STAND.front)
}

function validOnFloor(x: number, z: number): boolean {
  return inRoomXZ(x, z) && !FLOOR_OBSTACLES.some(rect => isInsideRect(x, z, rect))
}

/** 仅按几何坐标匹配已知可承载的非桌面/非地面支撑面，未知高度或区域一律返回 null。 */
export function findCustomSurface(x: number, y_m: number, z: number): Rect2D | null {
  for (const item of CUSTOM_SURFACES) {
    if (y_m >= item.yMin && y_m <= item.yMax &&
        x >= item.bounds.minX && x <= item.bounds.maxX &&
        z >= item.bounds.minZ && z <= item.bounds.maxZ) {
      return item.bounds
    }
  }
  return null
}

export function resolveSimPose(data: Record<string, unknown>): ResolvedSimPose | null {
  if (!data || Object.keys(data).some(key => !SIM_POSE_KEYS.includes(key))) return null
  const { x_m, y_m, z_m, turn_rad, head_deg = 0, surface } = data
  if (!isFiniteNumber(x_m) || !isFiniteNumber(z_m) || !isFiniteNumber(turn_rad) ||
      !isFiniteNumber(head_deg) || Math.abs(head_deg) > 55) return null
  if (y_m !== undefined && !isFiniteNumber(y_m)) return null
  if (surface !== undefined && surface !== 'desk' && surface !== 'floor' && surface !== 'custom') return null

  const resolvedSurface: SimSurface = surface ?? (
    y_m === undefined || Math.abs(y_m) <= 0.01 ? 'desk'
      : isFloorHeight(y_m) ? 'floor'
        : 'custom'
  )

  if (resolvedSurface === 'desk') {
    const y = y_m ?? 0
    if (Math.abs(y) > 0.01 || !validOnDesk(x_m, z_m)) return null
    return { x_m, y_m: 0, z_m, turn_rad, head_deg, surface: 'desk' }
  }

  if (resolvedSurface === 'floor') {
    const y = y_m ?? FLOOR_Y
    if (!isFloorHeight(y) || !validOnFloor(x_m, z_m)) return null
    return { x_m, y_m: Math.max(FLOOR_Y, y), z_m, turn_rad, head_deg, surface: 'floor' }
  }

  // custom 仅允许落在已知真实承载家具顶面内，禁止绕过桌面/地面校验或悬空全房间漫游。
  if (y_m === undefined || findCustomSurface(x_m, y_m, z_m) === null) return null
  return { x_m, y_m, z_m, turn_rad, head_deg, surface: 'custom' }
}

function clampValue(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

/** 拖拽小车时将目标点约束在当前支撑面的可达区域内，保证与后端校验容差完全一致。 */
export function clampToSurface(
  x: number,
  z: number,
  y_m: number,
  surface: SimSurface,
  fallbackX: number,
  fallbackZ: number,
): { x_m: number, z_m: number } {
  if (surface === 'desk') {
    let cx = clampValue(round4(x), -DESK_BOUNDS.halfWidth, DESK_BOUNDS.halfWidth)
    let cz = clampValue(round4(z), -DESK_BOUNDS.halfDepth, DESK_BOUNDS.halfDepth)
    const standHalf = DESK_STAND.halfWidth + DRAG_CLEARANCE_M
    const standFront = DESK_STAND.front + DRAG_CLEARANCE_M
    if (Math.abs(cx) < standHalf && cz < standFront) {
      const toFront = standFront - cz
      const toLeft = standHalf - cx
      const toRight = cx + standHalf
      if (toFront <= toLeft && toFront <= toRight) cz = round4(standFront)
      else cx = round4(toLeft < toRight ? standHalf : -standHalf)
    }
    return validOnDesk(cx, cz) ? { x_m: cx, z_m: cz } : { x_m: fallbackX, z_m: fallbackZ }
  }

  if (surface === 'floor') {
    let cx = clampValue(round4(x), ROOM_BOUNDS.minX, ROOM_BOUNDS.maxX)
    let cz = clampValue(round4(z), ROOM_BOUNDS.minZ, ROOM_BOUNDS.maxZ)
    for (let pass = 0; pass < 2; pass++) {
      const hit = FLOOR_OBSTACLES.find(rect => isInsideRect(cx, cz, rect))
      if (!hit) return { x_m: cx, z_m: cz }
      const candidates: Array<{ x: number, z: number, d: number }> = [
        { x: round4(hit.minX - DRAG_CLEARANCE_M), z: cz, d: Math.abs(cx - hit.minX) },
        { x: round4(hit.maxX + DRAG_CLEARANCE_M), z: cz, d: Math.abs(hit.maxX - cx) },
        { x: cx, z: round4(hit.minZ - DRAG_CLEARANCE_M), d: Math.abs(cz - hit.minZ) },
        { x: cx, z: round4(hit.maxZ + DRAG_CLEARANCE_M), d: Math.abs(hit.maxZ - cz) },
      ].filter(c => inRoomXZ(c.x, c.z)).sort((a, b) => a.d - b.d)
      const valid = candidates.find(c => !FLOOR_OBSTACLES.some(r => isInsideRect(c.x, c.z, r)))
      if (valid) return { x_m: valid.x, z_m: valid.z }
      if (candidates[0]) {
        cx = candidates[0].x
        cz = candidates[0].z
      }
    }
    return validOnFloor(cx, cz) ? { x_m: cx, z_m: cz } : { x_m: fallbackX, z_m: fallbackZ }
  }

  const bounds = findCustomSurface(fallbackX, y_m, fallbackZ)
  if (!bounds) return { x_m: fallbackX, z_m: fallbackZ }
  return {
    x_m: clampValue(round4(x), bounds.minX, bounds.maxX),
    z_m: clampValue(round4(z), bounds.minZ, bounds.maxZ),
  }
}

function pointToRectDistance(x: number, z: number, rect: Rect2D): number {
  const dx = Math.max(rect.minX - x, 0, x - rect.maxX)
  const dz = Math.max(rect.minZ - z, 0, z - rect.maxZ)
  return Math.hypot(dx, dz)
}

function rayToBoundsDistance(x: number, z: number, sin: number, cos: number, bounds: Rect2D, obstacles: readonly Rect2D[]): number {
  let best = Infinity
  if (sin > 1e-12) best = Math.min(best, Math.max(0, (bounds.maxX - x) / sin))
  else if (sin < -1e-12) best = Math.min(best, Math.max(0, (bounds.minX - x) / sin))
  if (cos > 1e-12) best = Math.min(best, Math.max(0, (bounds.maxZ - z) / cos))
  else if (cos < -1e-12) best = Math.min(best, Math.max(0, (bounds.minZ - z) / cos))

  for (const rect of obstacles) {
    if (sin > 1e-12 && x <= rect.minX) {
      const t = (rect.minX - x) / sin
      if (t >= 0 && t < best) {
        const zAt = z + cos * t
        if ((zAt > rect.minZ && zAt < rect.maxZ) || (zAt === rect.minZ && cos > 0) || (zAt === rect.maxZ && cos < 0)) {
          best = t
        }
      }
    } else if (sin < -1e-12 && x >= rect.maxX) {
      const t = (rect.maxX - x) / sin
      if (t >= 0 && t < best) {
        const zAt = z + cos * t
        if ((zAt > rect.minZ && zAt < rect.maxZ) || (zAt === rect.minZ && cos > 0) || (zAt === rect.maxZ && cos < 0)) {
          best = t
        }
      }
    }
    if (cos > 1e-12 && z <= rect.minZ) {
      const t = (rect.minZ - z) / cos
      if (t >= 0 && t < best) {
        const xAt = x + sin * t
        if ((xAt > rect.minX && xAt < rect.maxX) || (xAt === rect.minX && sin > 0) || (xAt === rect.maxX && sin < 0)) {
          best = t
        }
      }
    } else if (cos < -1e-12 && z >= rect.maxZ) {
      const t = (rect.maxZ - z) / cos
      if (t >= 0 && t < best) {
        const xAt = x + sin * t
        if ((xAt > rect.minX && xAt < rect.maxX) || (xAt === rect.minX && sin > 0) || (xAt === rect.maxX && sin < 0)) {
          best = t
        }
      }
    }
  }
  return best
}

/** 按当前支撑面（桌面含底座、地面含家具占位、床面等）求最近边界与沿车头方向的真实前方边界距离。 */
export function edgeDistances(pose: { x_m: number, y_m: number, z_m: number, turn_rad: number, fallen: boolean }) {
  const { x_m: x, y_m: y, z_m: z, turn_rad, fallen } = pose
  if (fallen) return { nearestEdge_m: 0, aheadEdge_m: 0 }

  let bounds: Rect2D
  let aheadObstacles: readonly Rect2D[] = []
  let nearestObstacles: readonly Rect2D[] = []
  if (isOnDeskPose(pose)) {
    bounds = { minX: -DESK_BOUNDS.halfWidth, maxX: DESK_BOUNDS.halfWidth, minZ: -DESK_BOUNDS.halfDepth, maxZ: DESK_BOUNDS.halfDepth }
    // 桌面 nearestEdge_m 保持为桌沿跌落距离（兼容既有 e2e-sim.mjs 断言），aheadEdge_m 纳入显示器底座禁入区。
    aheadObstacles = [{ minX: -DESK_STAND.halfWidth, maxX: DESK_STAND.halfWidth, minZ: -DESK_BOUNDS.halfDepth, maxZ: DESK_STAND.front }]
  } else if (isFloorHeight(y)) {
    bounds = ROOM_BOUNDS
    aheadObstacles = FLOOR_OBSTACLES
    nearestObstacles = FLOOR_OBSTACLES
  } else {
    const custom = findCustomSurface(x, y, z)
    if (!custom) return { nearestEdge_m: 0, aheadEdge_m: 0 }
    bounds = custom
  }

  let nearest = Math.min(x - bounds.minX, bounds.maxX - x, z - bounds.minZ, bounds.maxZ - z)
  if (nearest < 0) return { nearestEdge_m: 0, aheadEdge_m: 0 }
  for (const rect of aheadObstacles) {
    if (isInsideRect(x, z, rect)) return { nearestEdge_m: 0, aheadEdge_m: 0 }
  }
  for (const rect of nearestObstacles) {
    nearest = Math.min(nearest, pointToRectDistance(x, z, rect))
  }
  const sin = Math.abs(Math.sin(turn_rad)) < 1e-12 ? 0 : Math.sin(turn_rad)
  const cos = Math.abs(Math.cos(turn_rad)) < 1e-12 ? 0 : Math.cos(turn_rad)
  return {
    nearestEdge_m: nearest,
    aheadEdge_m: rayToBoundsDistance(x, z, sin, cos, bounds, aheadObstacles),
  }
}
