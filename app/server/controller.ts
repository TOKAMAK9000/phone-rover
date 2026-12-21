import {
  soundDirection, validateTool, VOICE_TTL_MS, type EmotePreset, type MoveArgs, type RoverPose, type RoverStateSnapshot,
  type ServerMessage, type ToolConfirmation, type ToolResult, type VoiceDirection,
} from '../shared/protocol.ts'
import { sensorSnapshot, turnToAzimuth, VIRTUAL_CAMERA_HFOV_DEG, wrap } from '../shared/sensor.ts'
import {
  DESK_BOUNDS, DESK_STAND, findCustomSurface, FLOOR_OBSTACLES, resolveSimPose, ROOM_BOUNDS,
  type Rect2D, type SimPoseInput, type SimSurface,
} from '../shared/sim.ts'
import { MockRoverDriver, type RoverDriver } from './rover-driver.ts'

const moves = {
  forward:  { small: 350, normal: 600, left:  60, right:  60 },
  backward: { small: 280, normal: 420, left: -60, right: -60 },
  left:     { small: 300, normal: 500, left: -60, right:  60 },
  right:    { small: 300, normal: 500, left:  60, right: -60 },
}
const angles = { left: 35, right: -35, center: 0 }
function origin(): RoverPose {
  return { x_m: 0, y_m: 0, z_m: 0.05, turn_rad: 0, pitch_rad: 0, roll_rad: 0, fallen: false,
    head_deg: 0, targetHead_deg: 0, leftPwm: 0, rightPwm: 0, travel_m: 0, moving: false }
}

const desk = DESK_BOUNDS
const stand = DESK_STAND
const speed = 0.10
const turnSpeed = 1.08
const degPerRad = 180 / Math.PI
const gravity = 9.81
const fallSeconds = Math.sqrt(2 * desk.height / gravity)
type Fall = { start: number, x: number, z: number, vx: number, vz: number, pitch: number, roll: number }

// 消除 sin(π)、cos(π/2) 的舍入误差，贴着桌沿行驶时不能误判越界。
function axisComponent(value: number) {
  return Math.abs(value) < 1e-12 ? 0 : value
}

function headAt(current: number, target: number, elapsedMs: number) {
  const max = Math.max(0, elapsedMs) * 108 / 1000
  const delta = target - current
  return Math.abs(delta) <= max ? target : current + Math.sign(delta) * max
}

function translateOnDesk(p: RoverPose, distance: number, start: number): Fall | undefined {
  if (!distance) return
  const { x_m: x, z_m: z } = p
  const sin = axisComponent(Math.sin(p.turn_rad))
  const cos = axisComponent(Math.cos(p.turn_rad))
  const dx = sin * distance
  const dz = cos * distance
  let xLimit = dx > 0 ? desk.halfWidth : -desk.halfWidth
  let zLimit = dz > 0 ? desk.halfDepth : -desk.halfDepth

  // 检查整段轨迹与底座正面、侧面的交点，斜穿拐角时终点可能已经在底座外。
  if (dz < 0 && z >= stand.front) {
    const xAtFront = x + dx * ((stand.front - z) / dz)
    if (Math.abs(xAtFront) < stand.halfWidth) zLimit = stand.front
  }
  if (Math.abs(x) >= stand.halfWidth && x * dx < 0) {
    const side = Math.sign(x) * stand.halfWidth
    const zAtSide = z + dz * ((side - x) / dx)
    if (zAtSide < stand.front || (zAtSide === stand.front && dz < 0)) xLimit = side
  }

  // 轮程只累计到首次接触底座或离桌的瞬间。恰好抵达桌沿仍在桌上。
  const tx = dx ? (xLimit - x) / dx : Infinity
  const tz = dz ? (zLimit - z) / dz : Infinity
  const fraction = Math.min(1, tx, tz)
  p.x_m = fraction === tx ? xLimit : x + dx * fraction
  p.z_m = fraction === tz ? zLimit : z + dz * fraction
  p.travel_m += distance * fraction
  if (Math.abs(distance) * (1 - fraction) <= 1e-12) return
  const side = tx < tz
  if (side ? Math.abs(xLimit) !== desk.halfWidth : Math.abs(zLimit) !== desk.halfDepth) return

  p.fallen = true
  p.fallEdge = side ? (dx > 0 ? 'left' : 'right') : (dz > 0 ? 'front' : 'back')
  // 桌沿外法线在车身局部 X 轴上的分量决定侧倾，沿行驶方向翻倒。
  const localX = side ? Math.sign(dx) * cos : -Math.sign(dz) * sin
  const direction = Math.sign(distance)
  return {
    start: start + Math.abs(distance) * fraction / speed * 1000,
    x: p.x_m, z: p.z_m, vx: direction * speed * sin, vz: direction * speed * cos,
    pitch: direction * Math.PI / 2, roll: localX ? -Math.asin(localX) : 0,
  }
}

function translateOnBounds(p: RoverPose, distance: number, bounds: Rect2D, obstacles: readonly Rect2D[]): void {
  if (!distance) return
  const { x_m: x, z_m: z } = p
  const sin = axisComponent(Math.sin(p.turn_rad))
  const cos = axisComponent(Math.cos(p.turn_rad))
  const dx = sin * distance
  const dz = cos * distance
  if (!dx && !dz) return

  let fraction = 1
  let snapX: number | undefined
  let snapZ: number | undefined

  const consider = (t: number, xVal?: number, zVal?: number) => {
    if (t < 0 || t > fraction) return
    if (t < fraction) {
      fraction = t
      snapX = xVal
      snapZ = zVal
    } else {
      if (xVal !== undefined) snapX = xVal
      if (zVal !== undefined) snapZ = zVal
    }
  }

  if (dx > 0) consider(Math.max(0, (bounds.maxX - x) / dx), bounds.maxX, undefined)
  else if (dx < 0) consider(Math.max(0, (bounds.minX - x) / dx), bounds.minX, undefined)
  if (dz > 0) consider(Math.max(0, (bounds.maxZ - z) / dz), undefined, bounds.maxZ)
  else if (dz < 0) consider(Math.max(0, (bounds.minZ - z) / dz), undefined, bounds.minZ)

  for (const rect of obstacles) {
    if (dx > 0 && x <= rect.minX) {
      const t = (rect.minX - x) / dx
      if (t >= 0 && t <= fraction) {
        const zAt = z + dz * t
        if ((zAt > rect.minZ && zAt < rect.maxZ) || (zAt === rect.minZ && dz > 0) || (zAt === rect.maxZ && dz < 0)) {
          consider(t, rect.minX, undefined)
        }
      }
    } else if (dx < 0 && x >= rect.maxX) {
      const t = (rect.maxX - x) / dx
      if (t >= 0 && t <= fraction) {
        const zAt = z + dz * t
        if ((zAt > rect.minZ && zAt < rect.maxZ) || (zAt === rect.minZ && dz > 0) || (zAt === rect.maxZ && dz < 0)) {
          consider(t, rect.maxX, undefined)
        }
      }
    }
    if (dz > 0 && z <= rect.minZ) {
      const t = (rect.minZ - z) / dz
      if (t >= 0 && t <= fraction) {
        const xAt = x + dx * t
        if ((xAt > rect.minX && xAt < rect.maxX) || (xAt === rect.minX && dx > 0) || (xAt === rect.maxX && dx < 0)) {
          consider(t, undefined, rect.minZ)
        }
      }
    } else if (dz < 0 && z >= rect.maxZ) {
      const t = (rect.maxZ - z) / dz
      if (t >= 0 && t <= fraction) {
        const xAt = x + dx * t
        if ((xAt > rect.minX && xAt < rect.maxX) || (xAt === rect.minX && dx > 0) || (xAt === rect.maxX && dx < 0)) {
          consider(t, undefined, rect.maxZ)
        }
      }
    }
  }

  p.x_m = snapX !== undefined ? snapX : Math.max(bounds.minX, Math.min(bounds.maxX, x + dx * fraction))
  p.z_m = snapZ !== undefined ? snapZ : Math.max(bounds.minZ, Math.min(bounds.maxZ, z + dz * fraction))
  p.travel_m += distance * fraction
}

type StopOperation = { done: Promise<void>, hold?: Promise<boolean>, holdId?: number }
type LocatedVoice = VoiceDirection & { angle_deg: number }
type Pulse = {
  callId: string
  args: MoveArgs
  fallPose?: RoverPose
  end: number
  stop: NodeJS.Timeout
  feed: NodeJS.Timeout
  pending: boolean
  complete: (error?: string) => void
}

type Motion = { supersede: () => void }

export class RoverController {
  private version = 1
  private pose = origin()
  private surface: SimSurface = 'desk'
  private customBounds?: Rect2D
  private emote: EmotePreset = 'neutral'
  private expressionTimer?: NodeJS.Timeout
  private pulse?: Pulse
  private fall?: Fall
  private lastTick: number
  private readonly ticker: NodeJS.Timeout
  private closed = false
  private motion?: Motion
  private stopping?: StopOperation
  private retryHold = false
  private stopState: 'ready' | 'stopping' | 'stop_failed' = 'ready'
  private headId = 0
  private pendingHead = false
  private headSettled?: () => void
  private stereo = false
  private voiceGeneration = 0
  private voiceTimestamp = -Infinity
  private voiceCutoff = -Infinity
  private discardedFutureTimestamp?: number
  private sound?: { voice: LocatedVoice, heading: number, sampledAt: number }
  private tracedVoice?: LocatedVoice

  constructor(private driver: RoverDriver, private publish: (msg: ServerMessage) => void = () => {},
    private now = () => performance.now(),
    private trace?: (type: string, detail: Record<string, unknown>) => void) {
    this.lastTick = now()
    this.ticker = setInterval(() => {
      if (this.pulse || this.fall || this.pose.head_deg !== this.pose.targetHead_deg) {
        this.advanceMotion()
        this.broadcast()
      }
    }, 1000 / 30).unref()
  }

  get epoch() { return this.version }
  get voiceSourceVersion() { return this.voiceGeneration }
  get motionArmed(): boolean { return true }

  snapshot(): RoverStateSnapshot {
    return { epoch: this.epoch, motionArmed: this.motionArmed, emote: this.emote, pose: { ...this.pose }, stopState: this.stopState }
  }

  private broadcast() {
    this.publish({ type: 'state', state: this.snapshot() })
  }

  private record(type: string, detail: Record<string, unknown>) {
    try { this.trace?.(type, detail) } catch { /* 记录失败不能阻止停车或动作回执。 */ }
  }

  private clearSound() {
    // 保留时间戳，避免复位或重设位姿后用重发的旧帧恢复方位。
    this.voiceGeneration++
    this.sound = undefined
    this.tracedVoice = undefined
  }

  resetVoiceSource(lastTimestamp = -Infinity) {
    this.clearSound()
    // 旧设备时钟偏快时只排除它的末帧，不能让新设备等到那个时刻才可用。
    if (this.voiceTimestamp > Date.now()) this.discardedFutureTimestamp = this.voiceTimestamp
    this.voiceTimestamp = Math.max(this.voiceCutoff, lastTimestamp)
    this.stereo = false
  }

  private headingDeg() {
    return this.pose.turn_rad * degPerRad + this.pose.head_deg
  }

  public updateVoiceDirection(voice: VoiceDirection): void {
    const { timestamp_ms, detected, stereo, angle_deg, confidence, left_rms, right_rms } = voice
    if (this.closed) return
    const now = Date.now()
    const empty = !detected && timestamp_ms === 0
    if (!empty && (!Number.isFinite(timestamp_ms) || timestamp_ms <= this.voiceTimestamp ||
        timestamp_ms === this.discardedFutureTimestamp || timestamp_ms > now + 5000)) return
    if (!stereo) {
      // 双声道音源断开或改为单声道，同一连接不能靠重发旧帧恢复方位。
      this.resetVoiceSource(empty ? this.voiceTimestamp : timestamp_ms)
      return
    }
    this.stereo = true
    // 双声道静音不覆盖最近一句，也不延长其有效期。
    if (!detected || now - timestamp_ms > VOICE_TTL_MS || angle_deg === null || !Number.isFinite(angle_deg)) return
    const gap = timestamp_ms - this.voiceTimestamp
    this.voiceTimestamp = timestamp_ms
    this.advanceMotion()
    const sample: LocatedVoice = { detected, stereo, direction: soundDirection(angle_deg), angle_deg, confidence,
      timestamp_ms, left_rms, right_rms }
    // 按采集时间扣除传输延迟，客户端时钟偏快也不能延长有效期。
    const sampledAt = this.lastTick - Math.max(0, now - timestamp_ms)
    // 上报时手机可能已经转过一段，旧客户端未给采样朝向时才用接收时的朝向。
    this.sound = { voice: sample, heading: voice.sample_heading_deg ?? this.headingDeg(), sampledAt }
    const last = this.tracedVoice
    // 跨过正前方边界时变化可能不足 12°，仍需记录新的方向分类。
    if (this.driver instanceof MockRoverDriver && (!last || gap >= 800 || last.direction !== sample.direction ||
        Math.abs(angle_deg - last.angle_deg) >= 12)) {
      this.tracedVoice = sample
      // Trace 的 timestamp_ms 是服务端事件时间，单独保留与回执同一时钟的采样时间。
      this.record('voice_direction', { ...sample, sample_timestamp_ms: timestamp_ms, head_deg: this.pose.head_deg })
    }
  }

  private sensor() {
    this.advanceMotion()
    const sample = this.sound
    // 只扣除采样后实际转过的角度，打断时保留未完成的转角。
    const turned = sample ? this.headingDeg() - sample.heading : 0
    const age = sample ? this.lastTick - sample.sampledAt : 0
    return sensorSnapshot(sample?.voice, turned, this.pose.head_deg, age, this.stereo)
  }

  // 只读复核投递时的测量，按回执姿态换算，不推进运动或延长样本寿命。
  voiceAt(turnRad: number, headDeg: number) {
    const sample = this.sound
    if (!sample) return
    const turned = wrap(turnRad * 180 / Math.PI + headDeg) - sample.heading
    return sensorSnapshot(sample.voice, turned, headDeg, this.now() - sample.sampledAt, this.stereo).voice
  }

  private advanceMotion() {
    this.integrate()
    if (this.pulse && this.pose.fallen) void this.stopWheels()
  }

  private integrate() {
    const time = this.now()
    const p = this.pose
    if (this.pulse && !p.fallen) {
      // 限制到脉冲截止时间，防止事件循环繁忙时模拟器多走一段。
      const dt = Math.max(0, Math.min(time, this.pulse.end) - this.lastTick) / 1000
      const distance = Math.sign(p.leftPwm + p.rightPwm) * speed * dt
      p.turn_rad += Math.sign(p.rightPwm - p.leftPwm) * turnSpeed * dt
      if (this.driver instanceof MockRoverDriver) {
        if (this.surface === 'desk') {
          this.fall = translateOnDesk(p, distance, this.lastTick)
          // 先保留离桌瞬间的位姿，零速请求发出后再记事件。
          if (this.fall) {
            const head_deg = headAt(p.head_deg, p.targetHead_deg, this.fall.start - this.lastTick)
            this.pulse.fallPose = { ...p, head_deg }
          }
        } else if (this.surface === 'floor') {
          translateOnBounds(p, distance, ROOM_BOUNDS, FLOOR_OBSTACLES)
        } else if (this.customBounds) {
          translateOnBounds(p, distance, this.customBounds, [])
        }
      } else {
        p.travel_m += distance
        p.x_m += Math.sin(p.turn_rad) * distance
        p.z_m += Math.cos(p.turn_rad) * distance
      }
    }
    p.head_deg = headAt(p.head_deg, p.targetHead_deg, time - this.lastTick)
    if (p.head_deg === p.targetHead_deg) this.headSettled?.()
    if (this.fall) {
      // 从越界时刻解析计算，停轮、打断或定时器延迟都不会改变落点。
      const f = this.fall
      const t = Math.min(fallSeconds, Math.max(0, time - f.start) / 1000)
      p.x_m = f.x + f.vx * t
      p.z_m = f.z + f.vz * t
      p.y_m = t === fallSeconds ? -desk.height : -gravity * t * t / 2
      p.pitch_rad = f.pitch * (t / fallSeconds)
      p.roll_rad = f.roll * (t / fallSeconds)
      if (t === fallSeconds) this.fall = undefined
    }
    this.lastTick = time
  }

  private setEmote(value: EmotePreset) {
    clearTimeout(this.expressionTimer)
    this.emote = value
    if (value !== 'neutral') {
      this.expressionTimer = setTimeout(() => {
        this.emote = 'neutral'
        this.broadcast()
      }, 3500)
    }
  }

  private stopWheels(error?: string, interruptHead = false) {
    // 重复停车复用零速回执。正常脉冲到期归零期间急停，仍要补上转头保持。
    if (this.stopping) {
      if (interruptHead) {
        this.integrate()
        this.holdHead(this.stopping)
      }
      return this.stopping.done
    }
    this.integrate()
    const pulse = this.pulse
    if (pulse) {
      clearInterval(pulse.feed)
      clearTimeout(pulse.stop)
      this.pulse = undefined
      if (pulse.fallPose && error !== 'feed_failed') error = 'fallen'
    }
    this.stopState = 'stopping'
    const operation: StopOperation = { done: Promise.resolve() }
    this.stopping = operation
    operation.done = this.confirmStop(operation, pulse, error)
    if (interruptHead) this.holdHead(operation)
    if (pulse?.fallPose) {
      this.record('fall', { pose: pulse.fallPose, fallEdge: pulse.fallPose.fallEdge,
        callId: pulse.callId, name: 'move', args: { ...pulse.args } })
    }
    this.broadcast()
    return operation.done
  }

  private holdHead(operation: StopOperation) {
    const previous = operation.hold
    if (this.pose.head_deg === this.pose.targetHead_deg &&
        (previous ? operation.holdId === this.headId : !this.retryHold && !this.pendingHead)) return
    // 停车已积分到当前时刻。取角后不得再次推进，否则保持目标会落后于实际头角。
    const current = this.setHeadTarget(this.pose.head_deg).then(() => true, () => false)
    operation.holdId = this.headId
    operation.hold = previous ? Promise.all([previous, current]).then(([a, b]) => a && b) : current
  }

  private async confirmStop(operation: StopOperation, pulse?: Pulse, error?: string) {
    // 零速优先，保持与零速并发。两项都结束后才允许下一次驱动车轮。
    let stopped = false
    try {
      await this.driver.setWheelPwm(0, 0)
      stopped = true
    } catch {
      // 仍要等保持结果，任何一项失败都保留故障。
    }
    // 保持失败只影响本次停车。下次急停可重新发送保持指令。
    let headFailed = false
    let confirmed: Promise<boolean> | undefined
    while (operation.hold && operation.hold !== confirmed) {
      confirmed = operation.hold
      headFailed = !await confirmed
    }
    if (confirmed) this.retryHold = headFailed
    this.stopping = undefined
    if (stopped) Object.assign(this.pose, { leftPwm: 0, rightPwm: 0, moving: false })
    if (!stopped || headFailed) {
      this.stopState = 'stop_failed'
      error = 'stop_failed'
      this.publish({ type: 'event', event: 'tool_rejected',
        detail: { error, headFailed }, state: this.snapshot() })
    } else {
      this.stopState = 'ready'
    }
    pulse?.complete(error)
    this.broadcast()
  }

  private finishPulse(pulse: Pulse, error?: string) {
    if (this.pulse !== pulse) return
    if (error) this.version++
    void this.stopWheels(error)
  }

  private move(callId: string, args: MoveArgs) {
    const { direction, step = 'small', distance_cm, angle_deg } = args
    const command = moves[direction]
    const duration_ms = angle_deg !== undefined ? angle_deg / degPerRad / turnSpeed * 1000
      : distance_cm !== undefined ? Math.round((distance_cm / 100) / speed * 1000) : command[step]
    const { left, right } = command
    this.integrate()
    const startTravel = this.pose.travel_m
    Object.assign(this.pose, { leftPwm: left, rightPwm: right, moving: true })
    return new Promise<Record<string, unknown>>(resolve => {
      const write = async () => {
        if (pulse !== this.pulse) return
        if (this.now() >= pulse.end) return this.finishPulse(pulse, pulse.pending ? 'feed_failed' : undefined)
        // 不叠发非零请求。上一轮仍未确认时保守停轮，避免迟到的续发覆盖停车。
        if (pulse.pending) return this.finishPulse(pulse, 'feed_failed')
        if (this.driver instanceof MockRoverDriver) {
          this.advanceMotion()
          if (pulse !== this.pulse) return
        }
        pulse.pending = true
        try {
          await this.driver.setWheelPwm(left, right)
          pulse.pending = false
        } catch {
          this.finishPulse(pulse, 'feed_failed')
        }
      }
      const pulse: Pulse = {
        callId, args, end: this.lastTick + duration_ms, pending: false,
        // 定时器会截断小数，向上取整再由积分按精确截止时刻收尾。
        stop: setTimeout(() => this.finishPulse(pulse, pulse.pending ? 'feed_failed' : undefined), Math.ceil(duration_ms)),
        feed: setInterval(() => void write(), 120),
        complete: error => {
          if (error) return resolve({ error })
          const moved_cm = Math.round(Math.abs(this.pose.travel_m - startTravel) * 1000) / 10
          resolve({
            direction,
            ...(angle_deg !== undefined ? { angle_deg }
              : distance_cm !== undefined ? { distance_cm, moved_cm } : { step, moved_cm }),
            duration_ms,
          })
        },
      }
      this.pulse = pulse
      void write()
      this.broadcast()
    })
  }

  private async setHeadTarget(target: number) {
    const id = ++this.headId
    this.pendingHead = true
    this.pose.targetHead_deg = target
    this.broadcast()
    try {
      await this.driver.setHeadAngle(target)
      if (id === this.headId) this.retryHold = false
      return id === this.headId
    } catch (error) {
      if (id !== this.headId) return false
      this.pose.targetHead_deg = this.pose.head_deg
      this.broadcast()
      throw error
    } finally {
      if (id === this.headId) this.pendingHead = false
    }
  }

  // 在同一时刻结算旧动作和回执。迟到的驱动确认不能再启动旧脉冲。
  private supersede() {
    this.integrate()
    const previous = this.motion
    this.motion = undefined
    this.headSettled?.()
    previous?.supersede()
  }

  async interrupt(reason = 'emergency_stop', interruptId?: string) {
    this.supersede()
    this.version++
    if (reason === 'hangup' || reason === 'rtc_disconnected') {
      this.voiceCutoff = Date.now()
      this.resetVoiceSource(this.voiceTimestamp)
    }
    const stopped = this.stopWheels(undefined, true)
    this.record('interrupt', { reason, interruptId, epoch: this.epoch })
    const detail = { reason, interruptId }
    this.publish({ type: 'event', event: 'interrupted', detail, state: this.snapshot() })
    await stopped
    return this.snapshot()
  }

  setSimPose(input: SimPoseInput): boolean {
    if (!(this.driver instanceof MockRoverDriver) || this.closed) return false
    const resolved = resolveSimPose(input as Record<string, unknown>)
    if (!resolved) return false
    const { x_m, y_m, z_m, turn_rad, head_deg, surface } = resolved
    this.clearSimulationMotion()
    const heading = Math.abs(turn_rad) <= Math.PI ? turn_rad : Math.atan2(Math.sin(turn_rad), Math.cos(turn_rad))
    this.clearSound()
    this.pose = { ...origin(), x_m, y_m, z_m, turn_rad: heading, head_deg, targetHead_deg: head_deg }
    this.surface = surface
    this.customBounds = surface === 'custom' ? findCustomSurface(x_m, y_m, z_m) ?? undefined : undefined
    this.lastTick = this.now()
    this.record('set_pose', { pose: { ...this.pose }, epoch: this.epoch })
    this.publish({ type: 'state', state: this.snapshot(), poseReset: true })
    return true
  }

  private clearSimulationMotion() {
    this.supersede()
    if (this.pulse || this.pose.moving) void this.stopWheels(undefined, true)
    else if (this.pendingHead || this.pose.head_deg !== this.pose.targetHead_deg) {
      void this.setHeadTarget(this.pose.head_deg).catch(() => {})
    }
    this.version++
    this.fall = undefined
  }

  async resetSim() {
    if (!(this.driver instanceof MockRoverDriver) || this.closed) return
    this.clearSimulationMotion()
    this.clearSound()
    this.pose = origin()
    this.surface = 'desk'
    this.customBounds = undefined
    this.lastTick = this.now()
    this.record('reset_sim', { pose: { ...this.pose }, epoch: this.epoch })
    this.publish({ type: 'state', state: this.snapshot(), poseReset: true })
  }

  async executeTool(callId: string, name: string, args: unknown, requestEpoch?: unknown,
    onConfirmed?: (pose: Pick<ToolConfirmation, 'epoch' | 'turn_rad'>,
      recorded: Record<string, unknown>) => boolean): Promise<ToolResult> {
    const tool = validateTool(name, args)
    const identity = { callId, name }
    this.record('tool_call', { ...identity, args, epoch: requestEpoch })
    const finish = (isError: boolean, result: Record<string, unknown>): ToolResult => {
      const response = { callId, name, isError, result }
      const recorded = { ...result }
      // 与本次 sensor() 在同一同步调用中取姿态，等待 WS 发送时版本可能已变化。
      if (!isError && onConfirmed?.({ epoch: this.epoch, turn_rad: this.pose.turn_rad }, recorded) === false) {
        // 只清空本次回执、执行广播和轨迹，保留原连接的测量。
        result.voice = recorded.voice = sensorSnapshot(undefined, 0, 0, 0, false).voice
      }
      this.record('tool_result', { ...identity, isError, result: recorded })
      this.publish({ type: 'event', event: isError ? 'tool_rejected' : 'tool_executed',
        detail: response, state: this.snapshot() })
      return response
    }
    const success = (result: Record<string, unknown>) => finish(false, { ...result, ...this.sensor() })
    const reject = (error: string) => finish(true, { error })
    if (!tool) return reject('invalid_tool_or_args')
    if (this.closed) return reject('closed')
    if (tool.name === 'stop') {
      const state = await this.interrupt('stop')
      return state.stopState === 'ready' ? success({ epoch: this.epoch }) : reject(state.stopState)
    }
    if (tool.name === 'emote') {
      this.setEmote(tool.args.preset)
      this.broadcast()
      return success({ preset: this.emote })
    }
    this.advanceMotion()
    if (this.pose.fallen) return reject('fallen')
    this.supersede()
    // 直连控制端没有通话首帧的锚点，按默认视场左缘 0°、初始朝向 0° 换算。
    const look = tool.name === 'look' ? tool.args : undefined
    const rotation = look?.angle_deg ?? (look?.azimuth_deg === undefined ? undefined :
      turnToAzimuth(VIRTUAL_CAMERA_HFOV_DEG / 2 - this.headingDeg(), look.azimuth_deg))
    const delta = rotation ?? (look?.direction === 'center' ? -this.pose.head_deg : look?.direction ? angles[look.direction] : 0)
    const target = wrap(this.pose.head_deg + delta)
    const bodyTurn = rotation !== undefined && Math.abs(target) > 15 ? target : 0
    const wheels: MoveArgs | undefined = tool.name === 'move' ? tool.args : bodyTurn ?
      { direction: bodyTurn > 0 ? 'left' : 'right', angle_deg: Math.abs(bodyTurn) } : undefined

    return new Promise<ToolResult>(resolve => {
      const motion: Motion = { supersede: () => resolve(success({ superseded: true })) }
      this.motion = motion
      const drive = async () => {
        if (this.pulse || this.stopping || this.pose.moving) {
          await this.stopWheels()
          if (this.stopState === 'stop_failed') return { error: 'stop_failed' }
        }
        if (!wheels || this.motion !== motion) return {}
        if (this.driver.prepareMove) await this.driver.prepareMove()
        if (this.motion !== motion) return {}
        return this.move(callId, wheels)
      }
      const aim = async () => {
        const head = tool.name === 'move' ? this.pose.head_deg : bodyTurn ? 0 : target
        if (tool.name === 'move' && !this.pendingHead && head === this.pose.targetHead_deg) return
        if (!await this.setHeadTarget(head) || this.motion !== motion) return
        if (this.pose.head_deg !== head) {
          await new Promise<void>(done => {
            this.headSettled = () => {
              this.headSettled = undefined
              done()
            }
          })
        }
      }
      void Promise.all([drive(), aim()]).then(([result]) => {
        if (this.motion !== motion) return
        this.motion = undefined
        if (result.error) resolve(finish(true, result))
        else resolve(success(tool.name === 'look' ? { angle_deg: delta, body_turn_deg: bodyTurn } : result))
      }).catch(error => {
        if (this.motion !== motion) return
        this.motion = undefined
        void this.interrupt('driver_failed').then(() => resolve(finish(true, {
          error: 'driver_failed', message: String(error),
        })))
      })
    })
  }

  async close() {
    if (this.closed) return
    this.supersede()
    this.closed = true
    this.version++
    this.headSettled?.()
    clearInterval(this.ticker)
    clearTimeout(this.expressionTimer)
    await this.stopWheels(undefined, true)
    if (this.stopState !== 'ready') throw new Error('停机时未确认停车')
  }
}
