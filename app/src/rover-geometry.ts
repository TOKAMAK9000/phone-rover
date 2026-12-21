import type { RoverPose } from '../shared/protocol.ts'
import { FLOOR_Y } from '../shared/sim.ts'

// GLB 的转轴相对车身、镜头相对转轴的位置，单位为米。
export const YAW_Y = 0.14557635
export const YAW_Z = -0.00665
export const CAMERA_Y = 0.182
export const CAMERA_Z = 0.026
export { FLOOR_Y }

/** 按 YXZ 旋转矩阵的第二行，求轮胎、底盘和后端橡胶件到地面的支撑高度。 */
export function roverRootY(pose: RoverPose): number {
  if (!pose.fallen) return pose.y_m
  const cp = Math.cos(pose.pitch_rad)
  const x = cp * Math.sin(pose.roll_rad)
  const y = cp * Math.cos(pose.roll_rad)
  const z = -Math.sin(pose.pitch_rad)
  const wheel = 0.0863 * Math.abs(x) + 0.0486 * Math.abs(z) + 0.04059 * (Math.hypot(y, z) - y)
  const chassis = 0.082 * Math.abs(x) + 0.092 * Math.abs(z) - 0.043 * y
  const bumper = (x > 0 ? 0.033 : 0.023) * x + 0.102 * z - 0.075 * y
  return Math.max(pose.y_m, FLOOR_Y + Math.max(wheel, chassis, bumper))
}
