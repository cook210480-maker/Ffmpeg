const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');

const app = express();
app.use(express.json({ limit: '20mb' }));

// Скачивание файла по URL во временный путь
function download(url, dest) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    const file = fs.createWriteStream(dest);
    client.get(url, (res) => {
      // поддержка редиректов (Google Drive часто редиректит)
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
    image_durations,          // <-- НОВОЕ: массив длительностей на каждую картинку
    width = 900,
    height = 1600,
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

    // 2. Вычисляем длительность каждой картинки
    let durations;
    if (Array.isArray(image_durations) && image_durations.length === images.length) {
      durations = image_durations.map(Number);           // используем присланные тайминги (например [4, 11])
    } else {
      const per = duration_sec / images.length;          // иначе делим поровну
      durations = images.map(() => per);
    }
    const total = durations.reduce((a, b) => a + b, 0);

    // 3. Скачиваем музыку (если есть)
    let musicPath = null;
    if (music_url) {
      musicPath = path.join(work, 'music.mp3');
      await download(music_url, musicPath);
    }

    // 4. Формируем ffmpeg concat-файл с индивидуальными длительностями
    // формат concat demuxer: file '...' / duration N (последний кадр нужно продублировать)
    let concat = '';
    for (let i = 0; i < imgPaths.length; i++) {
      concat += `file '${imgPaths[i]}'\n`;
      concat += `duration ${durations[i]}\n`;
    }
    concat += `file '${imgPaths[imgPaths.length - 1]}'\n`; // повтор последнего кадра — требование demuxer'а
    const concatPath = path.join(work, 'list.txt');
    fs.writeFileSync(concatPath, concat);

    const outPath = path.join(work, 'out.mp4');

    // 5. Собираем аргументы ffmpeg
    const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
               `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p`;

    const args = ['-y', '-f', 'concat', '-safe', '0', '-i', concatPath];
    if (musicPath) args.push('-i', musicPath);

    args.push('-vf', vf, '-c:v', 'libx264', '-pix_fmt', 'yuv420p');

    if (musicPath) {
      args.push('-c:a', 'aac', '-shortest'); // обрезаем аудио под длину видео
    }
    // жёстко фиксируем общую длительность видео
    args.push('-t', String(total), outPath);

    // 6. Запускаем ffmpeg
    await new Promise((resolve, reject) => {
      const ff = spawn('ffmpeg', args);
      let stderr = '';
      ff.stderr.on('data', (d) => { stderr += d.toString(); });
      ff.on('close', (code) => code === 0
        ? resolve()
        : reject(new Error('ffmpeg exited ' + code + '\n' + stderr)));
    });

    // 7. Отдаём результат (base64 в JSON, как раньше)
    const buf = fs.readFileSync(outPath);
    res.json({
      video_base64: buf.toString('base64'),
      duration_sec: total,
      image_durations: durations,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err.message || err) });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

app.listen(process.env.PORT || 3000, () => console.log('ffmpeg render up'));
