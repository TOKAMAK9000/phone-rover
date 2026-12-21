import { createPrivateKey, X509Certificate } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import selfsigned from 'selfsigned'

export function lanAddresses() {
  const ips = Object.values(networkInterfaces()).flatMap(list => (list ?? [])
    .filter(addr => addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('127.'))
    .map(addr => addr.address))
  return [...new Set(ips)].sort()
}

export async function loadCertificate(ips = lanAddresses(), dir = resolve(import.meta.dirname, '../.certs')) {
  const certPath = resolve(dir, 'localhost.pem')
  const keyPath = resolve(dir, 'localhost-key.pem')
  const addresses = ['127.0.0.1', ...ips]
  try {
    const [cert, key] = await Promise.all([readFile(certPath, 'utf8'), readFile(keyPath, 'utf8')])
    const cached = new X509Certificate(cert)
    // 直接检查证书，新增或移除网卡、私钥损坏和过期时均重新签发。
    if (cached.checkHost('localhost') && addresses.every(ip => cached.checkIP(ip)) &&
        cached.subjectAltName?.split(', ').length === addresses.length + 1 &&
        cached.validFromDate.getTime() <= Date.now() && cached.validToDate.getTime() > Date.now() + 86400000 &&
        cached.checkPrivateKey(createPrivateKey(key))) {
      return { cert, key }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') throw error
  }
  const pair = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
    algorithm: 'sha256',
    keySize: 2048,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [
        { type: 2, value: 'localhost' },
        ...addresses.map(ip => ({ type: 7 as const, ip })),
      ] },
    ],
  })
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(keyPath, pair.private, { mode: 0o600 })
  await writeFile(certPath, pair.cert)
  return { cert: pair.cert, key: pair.private }
}
