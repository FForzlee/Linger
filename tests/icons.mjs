// Original 32-unit window silhouette, supersampled at each target size.
import { writeFileSync } from 'node:fs'
import { crc32, deflateSync } from 'node:zlib'

function uint(n) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(n)
  return bytes
}
function chunk(type, data = Buffer.alloc(0)) {
  const body = Buffer.concat([Buffer.from(type), data])
  return Buffer.concat([uint(data.length), body, uint(crc32(body))])
}

function color(x, y) {
  const box = (left, top, right, bottom, r) =>
    Math.hypot(Math.max(left+r-x, x-right+r, 0), Math.max(top+r-y, y-bottom+r, 0)) <= r
  if (!box(1, 2, 31, 30, 6)) return null
  if (box(5, 6, 27, 26, 2)) {
    if (y < 10 || (x > 13 && x < 16)) return [247,255,248]
    if (x <= 13) return [102,222,193]
    if (Math.hypot(x-22, y-15.8) < 3.1) return [255,198,92]
    if (y > 21 + (21-x)*0.55) return [75,191,173]
  }
  return [17,58,72]
}

for (const size of [16,32,48,128]) {
  const bytes = Buffer.alloc(size * (size * 4 + 1))
  for (let y=0; y<size; y++) for (let x=0; x<size; x++) {
    let count = 0
    const sum = [0,0,0]
    for (let j=0; j<8; j++) for (let i=0; i<8; i++) {
      const pixel = color((x+(i+.5)/8)*32/size, (y+(j+.5)/8)*32/size)
      if (!pixel) continue
      count++
      pixel.forEach((c,k) => sum[k]+=c)
    }
    const offset = (size*4+1)*y + 1 + x*4
    if (count) sum.forEach((c,k) => bytes[offset+k] = Math.round(c/count))
    bytes[offset+3] = Math.round(count*255/64)
  }
  const header = Buffer.concat([uint(size),uint(size),Buffer.from([8,6,0,0,0])])
  writeFileSync(new URL('../Linger/icons/'+size+'.png',import.meta.url), Buffer.concat([
    Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT', deflateSync(bytes)),chunk('IEND')
  ]))
}
