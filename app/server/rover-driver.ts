export interface RoverDriver {
  initWatchdog(ms: number): Promise<void>
  prepareMove?(): Promise<void>
  setHeadAngle(deg: number): Promise<void>
  setWheelPwm(left: number, right: number): Promise<void>
}

export type RoverCommand =
  | { T: 136, cmd: number }
  | { T: 133, X: 0, Y: number, SPD: 45, ACC: 10 }
  | { T: 11, L: number, R: number }

function limit(n: number, min: number, max: number) {
  if (!Number.isFinite(n)) throw new RangeError('驱动参数必须为有限数值')
  return Math.max(min, Math.min(max, Math.round(n)))
}

abstract class CommandDriver implements RoverDriver {
  constructor(private centerY = 30, private headSign = 1) {
    if (!Number.isFinite(centerY) || ![1, -1].includes(headSign)) throw new Error('转头校准参数无效')
  }

  protected abstract send(cmd: RoverCommand): Promise<void>

  async initWatchdog(ms = 300) {
    if (!Number.isSafeInteger(ms) || ms <= 0) throw new RangeError('超时必须为正整数')
    await this.send({ T: 136, cmd: ms })
  }

  async setHeadAngle(deg: number) {
    const Y = limit(this.centerY + this.headSign * deg, -25, 85)
    await this.send({ T: 133, X: 0, Y, SPD: 45, ACC: 10 })
  }

  async setWheelPwm(left: number, right: number) {
    await this.send({ T: 11, L: limit(left, -255, 255), R: limit(right, -255, 255) })
  }
}

export class MockRoverDriver extends CommandDriver {
  readonly history: RoverCommand[] = []

  protected async send(cmd: RoverCommand) {
    if (this.history.length >= 4096) this.history.shift()
    this.history.push(cmd)
  }
}

export class WaveRoverHttpDriver extends CommandDriver {
  private readonly endpoint: string
  private readonly pending = new Set<AbortController>()
  private headRequest?: AbortController

  // 车端重启会恢复出厂超时，每一步开始前重新设置，失败时不得启动车轮。
  prepareMove() {
    return this.initWatchdog(300)
  }

  constructor(host: string, centerY = Number(process.env.ROVER_HEAD_CENTER_Y || 30),
    headSign = Number(process.env.ROVER_HEAD_SIGN || 1)) {
    super(centerY, headSign)
    if (!/^[a-zA-Z0-9.-]+(:\d+)?$/.test(host)) throw new Error('请填写小车主机地址，不含协议或路径')
    this.endpoint = new URL('/js?json=', 'http://' + host).href
  }

  protected async send(cmd: RoverCommand) {
    const json = JSON.stringify(cmd)
    if (Buffer.byteLength(json) >= 256) throw new RangeError('小车指令过长')
    const driving = cmd.T === 11 && (cmd.L !== 0 || cmd.R !== 0)
    // 停轮优先于尚未完成的非零请求，不在旧请求后排队。
    if (cmd.T === 11 && !driving) {
      for (const request of this.pending) request.abort()
    }
    const request = new AbortController()
    if (cmd.T === 133) {
      this.headRequest?.abort()
      this.headRequest = request
    }
    if (driving) this.pending.add(request)
    try {
      const res = await fetch(this.endpoint + encodeURIComponent(json), {
        method: 'GET', redirect: 'error', cache: 'no-store',
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(800)]),
      })
      // 固件正常响应也可能为 text/plane 和 null，只检查状态码。
      await res.body?.cancel()
      if (res.status !== 200) throw new Error('小车返回 HTTP ' + res.status)
    } finally {
      this.pending.delete(request)
      if (this.headRequest === request) this.headRequest = undefined
    }
  }
}
