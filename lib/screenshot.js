// Save a screenshot as a PNG and put the same image on the clipboard.
//
// The file name is a local timestamp, so shots sort by time and never need a
// dialog. Two shots in the same second get a -2, -3 suffix instead of one
// overwriting the other.
//
// fs, clipboard and path are injected so a test can run without a display.

function defaultShotDir(path, home) {
  return path.join(home, 'Pictures', 'darkblood');
}

function shotName(date) {
  const p = (n) => String(n).padStart(2, '0');
  return 'darkblood-' + date.getFullYear() + p(date.getMonth() + 1) + p(date.getDate()) +
    '-' + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds()) + '.png';
}

// image: a nativeImage (has toPNG). Returns { file, name, bytes }.
function saveShot({ image, dir, date, fs, clipboard, path }) {
  if (!image || typeof image.toPNG !== 'function') throw new Error('no image to save');
  const png = image.toPNG();
  if (!png || !png.length) throw new Error('the capture was empty');
  fs.mkdirSync(dir, { recursive: true });
  const base = shotName(date || new Date());
  let name = base;
  let file = path.join(dir, name);
  for (let i = 2; fs.existsSync(file) && i < 100; i++) {
    name = base.replace(/\.png$/, '-' + i + '.png');
    file = path.join(dir, name);
  }
  fs.writeFileSync(file, png);
  try { clipboard.writeImage(image); } catch {}
  return { file, name, bytes: png.length };
}

module.exports = { defaultShotDir, shotName, saveShot };
