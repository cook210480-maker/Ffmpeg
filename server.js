const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const crypto = require('crypto');

const app = express();
app.use(express.json({ limit: '20mb' }));

// Папка для готовых видео, которые отдаём по URL
const OUTPUT_DIR = path.join(os.tmpdir(), 'renders');
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// Статика: Download Video из n8n качает файл отсюда
app.use('/output', express.static(OUTPUT_DIR));

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(dest);
    client.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        file.close();
        return download(res.headers.location, dest).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        file.close();
        return reject(new Error('Download failed ' + res.statusCode + ' for ' + url));
      }
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
    }).on('error', (err) => { file.close(); reject(err); });
  });
}

app.post('/render', async (req, res) => {
  const {
    images = [],
    music_url,
    duration_sec = 15,
    image_durations,
    width = 900,
    height = 1350,          // <-- по умолчанию под ваши картинки 900x1350 (было 1600)
  } = req.body;

  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: 'no images' });
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'render-'));

  try {
    // 1. Скачиваем картинки
    const imgPaths = [];
    for (let i = 0; i < images.length; i++) {
      const p = path.join(work, `img${i}.png`);
      await download(images[i], p);
      imgPaths.push(p);
    }

    // 2. Длительность каждой картинки
    let durations;
    if (Array.isArray(image_durations) && image_durations.length === images.length) {
      durations = image_durations.map(Number);      // [4, 11]
    } else {
      const per = duration_sec / images.length;
      durations = images.map(() => per);
    }
    const total = durations.reduce((a, b) => a + b, 0);

    // 3. Музыка
    let musicPath = null;
    if (music_url) {
      musicPath = path.join(work, 'music.mp3');
      await download(music_url, musicPath);
    }

    // 4. concat-файл с индивидуальными длительностями
    let concat = '';
    for (let i = 0; i < imgPaths.length; i++) {
      concat += `file '${imgPaths[i]}'\n`;
      concat += `duration ${durations[i]}\n`;
    }
    concat += `file '${imgPaths[imgPaths.length - 1]}'\n`; // повтор последнего кадра
    const concatPath = path.join(work, 'list.txt');
    fs.writeFileSync(concatPath, concat);

    // 5. Готовим выходной файл в OUTPUT_DIR (чтобы отдать по URL)
    const fileName = 'render_' + crypto.randomBytes(6).toString('hex') + '.mp4';
    const outPath = path.join(OUTPUT_DIR, fileName);

    // scale + pad оставляем как страховку (если пришла картинка иного размера),
    // но при совпадении размеров pad ничего не добавит.
    const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
               `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25,format=yuv420p`;

    const args = [
      '-y',
      '-f', 'concat', '-safe', '0', '-i', concatPath,
    ];
    if (musicPath) args.push('-i', musicPath);

    args.push(
      '-vf', vf,
      '-c:v', 'libx264',
      '-preset', 'veryfast',   // <-- меньше памяти/CPU (было medium по умолчанию)
      '-crf', '26',
      '-threads', '2',         // <-- ключевое от OOM (было ~50 по умолчанию)
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
    );
    if (musicPath) args.push('-c:a', 'aac', '-b:a', '128k', '-shortest');
    args.push('-t', String(total), outPath);

    // 6. Запуск ffmpeg
    await new Promise((resolve, reject) => {
      const ff = spawn('ffmpeg', args);
      let stderr = '';
      ff.stderr.on('data', (d) => { stderr += d.toString(); });
      ff.on('close', (code) => code === 0
        ? resolve()
        : reject(new Error('ffmpeg exited ' + code + '\n' + stderr)));
      ff.on('error', reject);
    });

    // 7. Формируем публичный URL этого сервиса
    const base = process.env.PUBLIC_BASE_URL
      || (req.protocol + '://' + req.get('host'));
    const video_url = base + '/output/' + fileName;

    // авто-удаление файла через 30 минут, чтобы не забивать диск
    setTimeout(() => fs.rm(outPath, { force: true }, () => {}), 30 * 60 * 1000);

    // Возвращаем URL — совместимо с нодами Return Video / Download Video
    res.json({
      status: 'success',
      video_url,
      duration_sec: total,
      image_durations: durations,
      width, height,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err.message || err) });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

app.listen(process.env.PORT || 3000, () => console.log('ffmpeg render up'));
