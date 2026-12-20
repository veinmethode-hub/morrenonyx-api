import cors from 'cors'
import express from 'express'
import multer from 'multer'
import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const TMP_DIR = path.join(ROOT, 'runtime')
const PORT = Number(process.env.PORT || 8080)
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 500)
const MAX_CONCURRENT_JOBS = Math.max(1, Math.min(2, Number(process.env.MAX_CONCURRENT_JOBS || 2)))
const TEMP_TTL_MS = Math.max(1, Number(process.env.TEMP_TTL_MINUTES || 10)) * 60_000
const allowedOrigins = (process.env.ALLOWED_ORIGIN || 'http://localhost:5173').split(',').map((origin) => origin.trim()).filter(Boolean)
const jobs = []
let activeJobs = 0

await fs.mkdir(TMP_DIR, { recursive: true })
const app = express()
app.disable('x-powered-by')
app.use(cors({ origin: (origin, callback) => { if (!origin || allowedOrigins.includes(origin)) return callback(null, true); return callback(new Error('Origin not allowed')) } }))
app.get('/health', (_req, res) => res.json({ status: 'ok' }))

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith('video/') || (file.mimetype === 'application/octet-stream' && /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(file.originalname))),
})

function run(command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => error ? reject(Object.assign(new Error(stderr || error.message), { stderr, stdout, code: error.code })) : resolve({ stdout, stderr }))
  })
}
function ratio(value) { const [a, b] = String(value || '0/1').split('/').map(Number); return b ? a / b : Number(a || 0) }
function prettyBytes(bytes) { if (!Number.isFinite(bytes)) return '—'; const units = ['B', 'KB', 'MB', 'GB']; const i = Math.min(Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)), units.length - 1); return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}` }
function prettyDuration(seconds) { if (!Number.isFinite(seconds)) return '—'; const total = Math.round(seconds); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}` }
function specFromProbe(info, fileSize) {
  const stream = info.streams?.find((item) => item.codec_type === 'video')
  const audio = info.streams?.find((item) => item.codec_type === 'audio')
  const seconds = Number(info.format?.duration || stream?.duration)
  const bitrate = Number(info.format?.bit_rate)
  return { resolution: stream?.width && stream?.height ? `${stream.width} × ${stream.height}` : 'Tidak terbaca', fps: stream?.r_frame_rate && ratio(stream.r_frame_rate) ? `${ratio(stream.r_frame_rate).toFixed(3)} fps` : 'Tidak terbaca', codec: stream?.codec_name ? String(stream.codec_name).toUpperCase() : 'Tidak terbaca', profile: stream?.profile || 'Tidak terbaca', pixelFormat: stream?.pix_fmt || 'Tidak terbaca', bitrate: bitrate ? `${Math.round(bitrate / 1000)} kbps` : 'Tidak terbaca', duration: prettyDuration(seconds), size: prettyBytes(fileSize), audio: audio ? `${String(audio.codec_name || 'audio').toUpperCase()} · ${audio.channels || '?'} ch` : 'Tidak ada audio' }
}
async function probe(filePath) { const { stdout } = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath]); return JSON.parse(stdout) }
function outputName(original) { const base = path.basename(original, path.extname(original)).replace(/[^a-z0-9_-]/gi, '-').slice(0, 70) || 'morrenonyx-output'; return `${base}-onyx.mp4` }
function isClean(info) { const video = info.streams?.find((s) => s.codec_type === 'video'); const audioStreams = info.streams?.filter((s) => s.codec_type === 'audio') || []; const audio = audioStreams[0]; return Boolean(video && ['h264', 'hevc'].includes(video.codec_name) && audioStreams.length <= 1 && (!audio || ['aac', 'mp3', 'opus'].includes(audio.codec_name)) && Number(video.width) > 0 && Number(video.height) > 0) }
function isHdrOrTenBit(info) { const video = info.streams?.find((s) => s.codec_type === 'video'); const pixFmt = String(video?.pix_fmt || '').toLowerCase(); return pixFmt.includes('10') || ['smpte2084', 'arib-std-b67'].includes(video?.color_transfer) || video?.color_primaries === 'bt2020' || video?.color_space === 'bt2020nc' || video?.color_space === 'bt2020c' }
function videoSettings(info) { const video = info.streams?.find((s) => s.codec_type === 'video'); const fps = Math.max(1, ratio(video?.avg_frame_rate || video?.r_frame_rate || '30/1')); const pixels = Number(video?.width || 1080) * Number(video?.height || 1920); const target = pixels >= 2073600 ? 6_000_000 : pixels >= 921600 ? 4_000_000 : 2_800_000; return { fps, gop: Math.max(2, Math.round(fps * 2)), bitrate: target, maxrate: Math.round(target * 1.2), bufsize: target * 2 } }
function sourceColorArgs(info) { const video = info.streams?.find((s) => s.codec_type === 'video'); const args = []; if (video?.color_primaries && video.color_primaries !== 'unknown') args.push('-color_primaries', video.color_primaries); if (video?.color_transfer && video.color_transfer !== 'unknown') args.push('-color_trc', video.color_transfer); if (video?.color_space && video.color_space !== 'unknown') args.push('-colorspace', video.color_space); if (video?.color_range && video.color_range !== 'unknown') args.push('-color_range', video.color_range); return args }
async function transcode(job) {
  const { input, output, originalName } = job
  const info = await probe(input)
  const settings = videoSettings(info)
  const hdrOrTenBit = isHdrOrTenBit(info)
  const clean = isClean(info)
  let mode
  if (!hdrOrTenBit && clean) {
    mode = 'remux'
    try { await run('ffmpeg', ['-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '224k', '-ac', '2', '-map_metadata', '-1', '-movflags', '+faststart', output]) } catch { mode = 'enhanced' }
  }
  if (mode === 'enhanced' || (!mode && !hdrOrTenBit)) {
    mode = 'enhanced'
    await run('ffmpeg', ['-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=iw:ih:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-r', String(settings.fps), '-g', String(settings.gop), '-keyint_min', String(settings.gop), '-sc_threshold', '0', '-crf', '18', '-b:v', String(settings.bitrate), '-maxrate', String(settings.maxrate), '-bufsize', String(settings.bufsize), '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-c:a', 'aac', '-b:a', '224k', '-ac', '2', '-map_metadata', '-1', '-movflags', '+faststart', output])
  }
  if (hdrOrTenBit || mode === 'hq') {
    mode = 'hq'
    await run('ffmpeg', ['-y', '-i', input, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx265', '-preset', 'medium', '-profile:v', 'main10', '-pix_fmt', 'yuv420p10le', '-r', String(settings.fps), '-g', String(settings.gop), '-keyint_min', String(settings.gop), '-sc_threshold', '0', '-crf', '18', '-b:v', String(settings.bitrate), '-maxrate', String(settings.maxrate), '-bufsize', String(settings.bufsize), ...sourceColorArgs(info), '-c:a', 'aac', '-b:a', '256k', '-ac', '2', '-map_metadata', '-1', '-movflags', '+faststart', output])
  }
  const outputInfo = await probe(output)
  return { source: specFromProbe(info, job.fileSize), output: specFromProbe(outputInfo, (await fs.stat(output)).size), mode, filename: outputName(originalName) }
}
async function pump() { while (activeJobs < MAX_CONCURRENT_JOBS && jobs.length) { const job = jobs.shift(); activeJobs++; try { job.resolve(await transcode(job)) } catch (error) { job.reject(error) } finally { activeJobs--; setImmediate(pump) } } }
function enqueue(job) { return new Promise((resolve, reject) => { jobs.push({ ...job, resolve, reject }); pump() }) }
async function removeLater(...files) { setTimeout(() => Promise.all(files.map((file) => fs.rm(file, { force: true }).catch(() => undefined))), TEMP_TTL_MS) }

app.post('/transcode', upload.single('video'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Video wajib diunggah dan harus berformat video.' })
  const id = crypto.randomUUID(); const input = req.file.path; const output = path.join(TMP_DIR, `${id}.mp4`)
  try { const result = await enqueue({ input, output, originalName: req.file.originalname, fileSize: req.file.size }); await removeLater(input, output); res.json({ id, filename: result.filename, source: result.source, output: result.output, mode: result.mode, expiresInMinutes: Number(process.env.TEMP_TTL_MINUTES || 10) }) }
  catch (error) { await fs.rm(input, { force: true }); await fs.rm(output, { force: true }); const message = /Invalid data|moov atom not found|Invalid argument/i.test(error.message) ? 'Video tidak valid atau tidak didukung ffmpeg.' : 'Proses video gagal di server. Coba file lain atau ulangi.'; res.status(422).json({ error: message }) }
})
app.get('/download/:id', async (req, res) => { const file = path.join(TMP_DIR, `${req.params.id}.mp4`); try { await fs.access(file); res.download(file, 'morrenonyx-ready.mp4', { headers: { 'Content-Type': 'video/mp4' } }) } catch { res.status(404).json({ error: 'Hasil sudah kedaluwarsa atau tidak ditemukan.' }) } })
app.use((error, _req, res, _next) => { if (error.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: `Ukuran file melebihi batas ${MAX_UPLOAD_MB} MB.` }); if (error.message === 'Origin not allowed') return res.status(403).json({ error: 'Origin tidak diizinkan.' }); return res.status(400).json({ error: 'Upload tidak dapat diproses.' }) })
app.listen(PORT, '0.0.0.0', () => console.log(`morrenOnyx API listening on :${PORT} · max ${MAX_UPLOAD_MB}MB · ${MAX_CONCURRENT_JOBS} jobs`))
