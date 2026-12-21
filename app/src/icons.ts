/*!
 * 本地图标取自 https://www.npmjs.com/package/reicon/v/1.2.5 的 icons/*.js，使用 Outline 路径。
 * 按原图形中心和较长边归一化，关闭图标由 Add 旋转得到，退出全屏使用反向箭头。
 * https://github.com/dqev/reicon/blob/main/LICENSE
 *
 * MIT License
 * Copyright (c) 2025 REICON
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const icons = {
  // Play3
  play: fit(16.012, '<path d="M4 11.9999V8.43989C4 4.01989 7.13 2.2099 10.96 4.4199L14.05 6.1999L17.14 7.9799C20.97 10.1899 20.97 13.8099 17.14 16.0199L14.05 17.7999L10.96 19.5799C7.13 21.7899 4 19.9799 4 15.5599V11.9999Z"/>'),
  // Stop3
  square: fit(18, '<path d="M9.3 21H14.7C19.2 21 21 19.2 21 14.7V9.3C21 4.8 19.2 3 14.7 3H9.3C4.8 3 3 4.8 3 9.3V14.7C3 19.2 4.8 21 9.3 21Z"/>'),
  // Microphone
  mic: fit(19.3333, '<rect x="7.6666" y="2.3333" width="8.6666" height="12.6666" rx="4.3333" ry="4.3333" fill="none"></rect><path d="M 20.3333 10.6666 c 0 4.6027 -3.7307 8.3333 -8.3333 8.3333 h 0 c -4.6027 0 -8.3333 -3.7307 -8.3333 -8.3333" fill="none"></path><line x1="12" y1="19" x2="12" y2="21.6666" fill="none"></line>'),
  // MicrophoneSlash
  micOff: fit(19.3333, '<path d="M 16.3333 7.6666 V 6.6666 C 16.3333 4.2735 14.3933 2.3333 12 2.3333 C 9.6066 2.3333 7.6666 4.2735 7.6666 6.6666 V 10.6666 C 7.6666 12.2045 8.4677 13.5553 9.6754 14.3244" fill="none"></path> <path d="M 6.812 17.188 C 4.896 15.6613 3.6667 13.3066 3.6667 10.6666" fill="none"></path> <path d="M 20.3333 10.6666 C 20.3333 15.2693 16.6026 19 11.9999 19 C 11.5747 19 11.1574 18.9682 10.7497 18.9069" fill="none"></path> <path d="M 12 19 V 21.6666" fill="none"></path> <path d="M 2.6667 21.3333 L 21.3333 2.6667" fill="none"></path>'),
  // Video3
  camera: fit(20, '<path d="M12.53 20.4201H6.21C3.05 20.4201 2 18.3201 2 16.2101V7.79008C2 4.63008 3.05 3.58008 6.21 3.58008H12.53C15.69 3.58008 16.74 4.63008 16.74 7.79008V16.2101C16.74 19.3701 15.68 20.4201 12.53 20.4201Z"/><path d="M19.52 17.0999L16.74 15.1499V8.83989L19.52 6.88989C20.88 5.93989 22 6.51989 22 8.18989V15.8099C22 17.4799 20.88 18.0599 19.52 17.0999Z"/><path d="M11.5 11C12.3284 11 13 10.3284 13 9.5C13 8.67157 12.3284 8 11.5 8C10.6716 8 10 8.67157 10 9.5C10 10.3284 10.6716 11 11.5 11Z"/>'),
  // VideoSlash
  cameraOff: fit(20.0195, '<path d="M16.63 7.58008C16.63 7.58008 16.66 6.63008 16.63 6.32008C16.46 4.28008 15.13 3.58008 12.52 3.58008H6.21C3.05 3.58008 2 4.63008 2 7.79008V16.2101C2 17.4701 2.38 18.7401 3.37 19.5501L4 20.0001"/><path d="M16.7398 10.9502V16.2102C16.7398 19.3702 15.6898 20.4202 12.5298 20.4202H7.25977"/><path d="M22.0002 6.74023V15.8102C22.0002 17.4802 20.8802 18.0602 19.5202 17.1002L16.7402 15.1502"/><path d="M22.0195 2.18994L2.01953 22.1899"/>', 12.01, 12.19),
  // StopCircle3
  stop: fit(20, '<path d="M11.97 22C17.4928 22 21.97 17.5228 21.97 12C21.97 6.47715 17.4928 2 11.97 2C6.44712 2 1.96997 6.47715 1.96997 12C1.96997 17.5228 6.44712 22 11.97 22Z"/><path d="M10.73 16.23H13.27C15.39 16.23 16.23 15.38 16.23 13.27V10.73C16.23 8.61002 15.38 7.77002 13.27 7.77002H10.73C8.61002 7.77002 7.77002 8.62002 7.77002 10.73V13.27C7.77002 15.38 8.62002 16.23 10.73 16.23Z"/>', 11.97),
  // SidebarRight2
  panel: fit(20, '<path d="M21.97 15V9C21.97 4 19.97 2 14.97 2H8.96997C3.96997 2 1.96997 4 1.96997 9V15C1.96997 20 3.96997 22 8.96997 22H14.97C19.97 22 21.97 20 21.97 15Z"/><path d="M14.97 2V22"/><path d="M7.96997 9.43994L10.53 11.9999L7.96997 14.5599"/>', 11.97),
  // Add
  close: fit(8.4853, '<path d="M6 12H18"/><path d="M12 18V6"/>', 12, 12, 45),
  // RotateLeft
  reset: fit(19.99, '<path d="M9.11008 5.0799C9.98008 4.8199 10.9401 4.6499 12.0001 4.6499C16.7901 4.6499 20.6701 8.5299 20.6701 13.3199C20.6701 18.1099 16.7901 21.9899 12.0001 21.9899C7.21008 21.9899 3.33008 18.1099 3.33008 13.3199C3.33008 11.5399 3.87008 9.8799 4.79008 8.4999"/><path d="M7.87012 5.32L10.7601 2"/><path d="M7.87012 5.32007L11.2401 7.78007"/>'),
  // VolumeHigh
  volume: fit(20, '<path d="M2 10V14C2 16 3 17 5 17H6.43C6.8 17 7.17 17.11 7.49 17.3L10.41 19.13C12.93 20.71 15 19.56 15 16.59V7.41003C15 4.43003 12.93 3.29003 10.41 4.87003L7.49 6.70003C7.17 6.89003 6.8 7.00003 6.43 7.00003H5C3 7.00003 2 8.00003 2 10Z"/><path d="M18 8C19.78 10.37 19.78 13.63 18 16"/><path d="M19.83 5.5C22.72 9.35 22.72 14.65 19.83 18.5"/>'),
  // Flash2
  bolt: fit(19.8, '<path d="M6.08913 13.2799H9.17913V20.4799C9.17913 22.1599 10.0891 22.4999 11.1991 21.2399L18.7691 12.6399C19.6991 11.5899 19.3091 10.7199 17.8991 10.7199H14.8091V3.5199C14.8091 1.8399 13.8991 1.4999 12.7891 2.7599L5.21913 11.3599C4.29913 12.4199 4.68913 13.2799 6.08913 13.2799Z"/>'),
  // Maximize6
  fullscreen: fit(20, '<path d="M2 9V6.5C2 4.01 4.01 2 6.5 2H9"/><path d="M15 2H17.5C19.99 2 22 4.01 22 6.5V9"/><path d="M22 16V17.5C22 19.99 19.99 22 17.5 22H16"/><path d="M9 22H6.5C4.01 22 2 19.99 2 17.5V15"/>'),
  // Maximize5
  fullscreenExit: fit(18, '<path d="M13.5 4.5V10.5H19.5M4.5 13.5H10.5V19.5M21 3L13.5 10.5M10.5 13.5L3 21"/>'),
  // Copy3
  copy: fit(20, '<path d="M16 12.9V17.1C16 20.6 14.6 22 11.1 22H6.9C3.4 22 2 20.6 2 17.1V12.9C2 9.4 3.4 8 6.9 8H11.1C14.6 8 16 9.4 16 12.9Z"/><path d="M22 6.9V11.1C22 14.6 20.6 16 17.1 16H16V12.9C16 9.4 14.6 8 11.1 8H8V6.9C8 3.4 9.4 2 12.9 2H17.1C20.6 2 22 3.4 22 6.9Z"/>'),
  // TickCircle
  check: fit(20, '<path d="M12 22C17.5 22 22 17.5 22 12C22 6.5 17.5 2 12 2C6.5 2 2 6.5 2 12C2 17.5 6.5 22 12 22Z"/><path d="M7.75 12L10.58 14.83L16.25 9.17004"/>'),
  // ChevronDown
  chevronDown: fit(16.6666, '<polyline points="20.3333 8.6666 12 17 3.6667 8.6666" fill="none"></polyline>', 12, 12.8333),
  // Location
  pin: fit(19.3333, '<circle cx="12" cy="6.6666" r="4.3333" fill="none"></circle><line x1="12" y1="17.6666" x2="12" y2="11" fill="none"></line><path d="M 16 16.572 c 3.3427 0.42 5.6667 1.3493 5.6667 2.428 0 1.4733 -4.328 2.6667 -9.6666 2.6667 s -9.6666 -1.1933 -9.6666 -2.6667 c 0 -1.0787 2.324 -2.0093 5.6667 -2.428" fill="none"></path>'),
}

export type IconName = keyof typeof icons

function fit(span: number, shape: string, x = 12, y = 12, rotation = 0): string {
  // 18px 视觉盒含两边各 0.75px 描边，缩放路径时线宽保持 1.5px。
  const transform = `translate(12 12) scale(${16.5 / span}) rotate(${rotation}) translate(${-x} ${-y})`
  return `<g transform="${transform}">${shape}</g>`
}

export function iconSvg(name: IconName): string {
  return `<svg class="icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`
}
