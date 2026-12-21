export interface DeviceGuardCallbacks {
  onFullscreenChange: (active: boolean) => void
}

export class DeviceGuard {
  private readonly callbacks: DeviceGuardCallbacks
  private wakeLockSentinel: WakeLockSentinel | null = null
  private wakeLockArmed = false

  constructor(callbacks: DeviceGuardCallbacks) {
    this.callbacks = callbacks
    document.addEventListener('visibilitychange', this.handleVisibilityChange)
    document.addEventListener('fullscreenchange', this.handleFullscreenChange)
    // 首次用户交互后自动申请屏幕常亮锁，防止手机上车运行期间息屏。
    window.addEventListener('pointerdown', this.handleFirstGesture, { once: true, passive: true })
  }

  get isWakeLockActive(): boolean {
    return this.wakeLockSentinel !== null && !this.wakeLockSentinel.released
  }

  get isFullscreen(): boolean {
    return Boolean(document.fullscreenElement)
  }

  get fullscreenSupported(): boolean {
    return typeof document.documentElement.requestFullscreen === 'function'
  }

  async armWakeLock(): Promise<boolean> {
    this.wakeLockArmed = true
    return this.acquireWakeLock()
  }

  async toggleFullscreen(): Promise<boolean> {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen()
        return false
      }
      if (typeof document.documentElement.requestFullscreen === 'function') {
        await document.documentElement.requestFullscreen()
        return true
      }
    } catch {
      // 浏览器拒绝或当前环境不支持全屏时静默降级
    }
    return this.isFullscreen
  }

  destroy(): void {
    document.removeEventListener('visibilitychange', this.handleVisibilityChange)
    document.removeEventListener('fullscreenchange', this.handleFullscreenChange)
    window.removeEventListener('pointerdown', this.handleFirstGesture)
    if (this.wakeLockSentinel) {
      void this.wakeLockSentinel.release().catch(() => {})
      this.wakeLockSentinel = null
    }
  }

  private async acquireWakeLock(): Promise<boolean> {
    if (document.visibilityState !== 'visible') return false
    if (!('wakeLock' in navigator) || typeof navigator.wakeLock?.request !== 'function') return false
    if (this.isWakeLockActive) return true

    try {
      const sentinel = await navigator.wakeLock.request('screen')
      this.wakeLockSentinel = sentinel
      sentinel.addEventListener('release', () => {
        if (this.wakeLockSentinel === sentinel) {
          this.wakeLockSentinel = null
        }
      })
      return true
    } catch {
      return false
    }
  }

  private readonly handleFirstGesture = (): void => {
    void this.armWakeLock()
  }

  private readonly handleVisibilityChange = (): void => {
    if (this.wakeLockArmed && document.visibilityState === 'visible') void this.acquireWakeLock()
  }

  private readonly handleFullscreenChange = (): void => {
    this.callbacks.onFullscreenChange(this.isFullscreen)
  }
}

