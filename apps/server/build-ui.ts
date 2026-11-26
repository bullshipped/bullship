// Copies the built UI next to the bundled server and writes brotli and gzip copies of every
// text file, so the server sends compressed files without compressing per request. Also puts
// Bullship's LICENSE next to the server, so the npm package and the image carry it.
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'

cpSync(join(import.meta.dirname, '../../LICENSE'), join(import.meta.dirname, 'dist/LICENSE'))
const out = join(import.meta.dirname, 'dist/public')
cpSync(join(import.meta.dirname, '../web/dist'), out, { recursive: true })
for (const file of readdirSync(out, { recursive: true, encoding: 'utf8' })) {
  if (!/\.(html|js|css|svg|json)$/.test(file)) continue
  const body = readFileSync(join(out, file))
  writeFileSync(join(out, `${file}.br`), brotliCompressSync(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }))
  writeFileSync(join(out, `${file}.gz`), gzipSync(body, { level: 9 }))
}
