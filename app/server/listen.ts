import type { Server } from 'node:http'

// 某些 Windows 主机把动态端口范围设为 1024 起。跳过浏览器和 fetch 禁用的动态端口。
const blocked = new Set([1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6697, 10080])

export function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => {
      server.off('error', reject)
      const address = server.address()
      if (!address || typeof address === 'string') return reject(new Error('无法读取端口'))
      if (!port && blocked.has(address.port)) {
        server.close(() => resolve(listen(server, port, host)))
      } else resolve(address.port)
    })
  })
}
