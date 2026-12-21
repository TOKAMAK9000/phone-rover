// 浏览器在内存中录制图案与双音伴奏，不依赖磁盘样片、系统编解码器或采集设备。
export async function makeVideo(page) {
  const base64 = await page.evaluate(async () => {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const ctx = canvas.getContext('2d')
    const stream = canvas.captureStream(20)
    const audio = new AudioContext()
    const output = audio.createMediaStreamDestination()
    for (const hz of [330, 495]) {
      const tone = audio.createOscillator()
      const gain = audio.createGain()
      tone.frequency.value = hz
      gain.gain.value = 0.22
      tone.connect(gain).connect(output)
      tone.start()
    }
    stream.addTrack(output.stream.getAudioTracks()[0])
    await audio.resume()
    const start = performance.now()
    function paint() {
      for (const [i, color] of ['#ec3020', '#19ce48', '#2434ed', '#ffde24'].entries()) {
        ctx.fillStyle = color
        ctx.fillRect(160 * i, 0, 160, 360)
      }
      ctx.fillStyle = 'white'
      ctx.fillRect(256 + 240 * Math.sin((performance.now() - start) * Math.PI / 800), 30, 128, 300)
    }
    const timer = setInterval(paint, 50)
    try {
      const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8,opus' })
      const chunks = []
      const result = new Promise((resolve, reject) => {
        recorder.ondataavailable = event => chunks.push(event.data)
        recorder.onerror = event => reject(event.error)
        recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }))
      })
      recorder.start()
      paint()
      await new Promise(resolve => setTimeout(resolve, 1600))
      recorder.stop()
      const file = await result
      const reader = new FileReader()
      return await new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result.split(',')[1])
        reader.onerror = () => reject(reader.error)
        reader.readAsDataURL(file)
      })
    } finally {
      clearInterval(timer)
      stream.getTracks().forEach(track => track.stop())
      await audio.close()
    }
  })
  return { name: '含音轨彩条.webm', mimeType: 'video/webm', buffer: Buffer.from(base64, 'base64') }
}
