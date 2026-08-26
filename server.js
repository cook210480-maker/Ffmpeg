const express = require('express');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');

const app = express();
app.use(express.json({ limit: '5mb' }));

const PORT = process.env.PORT || 3000;
// Публичный базовый URL сервиса. На Railway задайте переменную PUBLIC_BASE_URL,
// например https://ffmpeg-production-1fe1.up.railway.app
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const OUTPUT_DIR = path.join(__dirname, 'public', 'output');

// Отдаём готовые видео статикой: GET /output/<file>.mp4
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
app.use('/output', express.static(OUTPUT_DIR));

app.get('/health', (_req, res) => res.json({ ok: true }));

// Скачивание файла по URL во временный путь
async function download(url, destPath) {
  const resp = await fetch(url, { redirect: 'follow' });
  if (!resp.ok) {
    throw new Error(`Не удалось скачать ${url}: HTTP ${resp.status}`);
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (!buf.length) throw new Error(`Пустой файл по ссылке: ${url}`);
  await fsp.writeFile(destPath, buf);
  return destPath;
}

// Запуск ffmpeg с полным сбором stderr
function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    ff.stderr.on('data', (d) => { stderr += d.toString(); });
    ff.on('error', reject);
    ff.on('close', (code) => {
      if (code === 0) resolve(stderr);
      else reject(new Error(stderr || `ffmpeg завершился с кодом ${code}`));
    });
  });
}

app.post('/render', async (req, res) => {
  const jobId = crypto.randomUUID();
  const workDir = path.join(os.tmpdir(), jobId);

  try {
    const body = req.body || {};
    const images = Array.isArray(body.images) ? body.images.filter(Boolean) : [];
    const musicUrl = body.music_url || null;
    const totalDuration = Number(body.duration_sec) > 0 ? Number(body.duration_sec) : 15;
    const width = Number(body.width) > 0 ? Math.round(Number(body.width)) : 900;
    const height = Number(body.height) > 0 ? Math.round(Number(body.height)) : 1600;

    if (images.length === 0) {
      return res.status(400).json({ success: false, error: 'Не передан ни один image_url' });
    }

    await fsp.mkdir(workDir, { recursive: true });

    // Скачиваем картинки
    const imgPaths = [];
    for (let i = 0; i < images.length; i++) {
      const p = path.join(workDir, `img${i}.img`);
      await download(images[i], p);
      imgPaths.push(p);
    }

    // Скачиваем музыку (если есть)
    let musicPath = null;
    if (musicUrl) {
      musicPath = path.join(workDir, 'music.mp3');
      try {
        await download(musicUrl, musicPath);
      } catch (e) {
        musicPath = null; // без музыки, но видео всё равно соберём
      }
    }

    const perImage = totalDuration / imgPaths.length; // длительность одного кадра
    const outPath = path.join(OUTPUT_DIR, `${jobId}.mp4`);

    // Формируем входы: каждая картинка зациклена на perImage секунд
    const args = ['-y'];
    for (const p of imgPaths) {
      args.push('-loop', '1', '-t', perImage.toFixed(3), '-i', p);
    }
    if (musicPath) args.push('-i', musicPath);

    // filter_complex: масштаб с сохранением пропорций + чёрные поля до width×height
    const parts = [];
    for (let i = 0; i < imgPaths.length; i++) {
      parts.push(
        `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black,` +
        `setsar=1,fps=30,format=yuv420p[v${i}]`
      );
    }
    const concatInputs = imgPaths.map((_, i) => `[v${i}]`).join('');
    parts.push(`${concatInputs}concat=n=${imgPaths.length}:v=1:a=0[vout]`);

    args.push('-filter_complex', parts.join(';'));
    args.push('-map', '[vout]');
    if (musicPath) args.push('-map', `${imgPaths.length}:a`);

    // Кодек и — ГЛАВНОЕ — ограничение потоков, чтобы не убивало по памяти
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23',
      '-pix_fmt', 'yuv420p',
      '-threads', '2'
    );
    if (musicPath) {
      args.push('-c:a', 'aac', '-b:a', '128k', '-shortest');
    }
    args.push('-movflags', '+faststart', outPath);

    await runFfmpeg(args);

    const stat = await fsp.stat(outPath);
    const base = PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`;
    const videoUrl = `${base}/output/${jobId}.mp4`;

    res.json({
      success: true,
      video_url: videoUrl,
      duration_sec: totalDuration,
      width,
      height,
      size_bytes: stat.size,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: String(err && err.message ? err.message : err) });
  } finally {
    // Чистим временные файлы (готовое видео лежит в OUTPUT_DIR отдельно)
    fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

app.listen(PORT, () => {
  console.log(`ffmpeg render service on :${PORT}`);
});
