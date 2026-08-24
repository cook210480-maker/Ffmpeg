const express = require("express");
const { execFile } = require("child_process");
const { randomUUID } = require("crypto");
const fs = require("fs/promises");
const fss = require("fs");
const path = require("path");
const os = require("os");

const app = express();
app.use(express.json({ limit: "5mb" }));

const PUBLIC_DIR = path.join(__dirname, "public");
fss.mkdirSync(PUBLIC_DIR, { recursive: true });
app.use("/videos", express.static(PUBLIC_DIR));

async function download(url, dest) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed ${res.status}: ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(dest, buf);
}

app.post("/render", async (req, res) => {
  const { images = [], music_url, duration_sec = 15 } = req.body || {};
  if (!Array.isArray(images) || images.length === 0) {
    return res.status(400).json({ error: "images[] required" });
  }
  const job = randomUUID();
  const work = path.join(os.tmpdir(), job);
  await fs.mkdir(work, { recursive: true });

  try {
    // скачиваем картинки
    const imgFiles = [];
    for (let i = 0; i < images.length; i++) {
      const f = path.join(work, `img${i}.jpg`);
      await download(images[i], f);
      imgFiles.push(f);
    }
    // музыка (необязательна)
    let musicFile = null;
    if (music_url) {
      musicFile = path.join(work, "music.mp3");
      await download(music_url, musicFile);
    }

    const per = (duration_sec / imgFiles.length).toFixed(3);
    const args = ["-y"];
    imgFiles.forEach((f) => args.push("-loop", "1", "-t", per, "-i", f));
    if (musicFile) args.push("-i", musicFile);

    // фильтр: каждую картинку кропаем в 1080x1920, затем concat
    let filter = "";
    imgFiles.forEach((_, i) => {
      filter += `[${i}:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1[v${i}];`;
    });
    filter += imgFiles.map((_, i) => `[v${i}]`).join("") +
      `concat=n=${imgFiles.length}:v=1:a=0[vout]`;

    const out = path.join(PUBLIC_DIR, `${job}.mp4`);
    args.push("-filter_complex", filter, "-map", "[vout]");
    if (musicFile) args.push("-map", `${imgFiles.length}:a`, "-c:a", "aac", "-shortest");
    args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "30",
      "-t", String(duration_sec), out);

    await new Promise((resolve, reject) => {
      execFile("ffmpeg", args, { timeout: 110000 }, (err, _o, stderr) =>
        err ? reject(new Error(stderr || err.message)) : resolve());
    });

    const base = `${req.protocol}://${req.get("host")}`;
    res.json({ video_url: `${base}/videos/${job}.mp4` });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  } finally {
    fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
});

app.get("/", (_req, res) => res.send("ok"));
app.listen(process.env.PORT || 3000, () => console.log("ffmpeg render up"));
