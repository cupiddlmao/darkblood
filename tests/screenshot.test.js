// Screenshot saving: timestamped name, folder creation, clipboard copy.
// fs, clipboard and the image are faked; no display and no real capture.
// Run with: npm test
const path = require('path');
const { defaultShotDir, shotName, saveShot } = require('../lib/screenshot.js');

let fail = 0;
const check = (name, cond, extra) => {
  console.log((cond ? 'ok   ' : 'FAIL ') + name + (cond || !extra ? '' : ' — ' + extra));
  if (!cond) fail++;
};

function makeFs(existing = []) {
  const made = [];
  const written = [];
  return {
    made, written,
    existsSync: (f) => existing.includes(f),
    mkdirSync: (d) => made.push(d),
    writeFileSync: (f, b) => { written.push({ f, b }); existing.push(f); }
  };
}

const fixed = new Date(2026, 11, 10, 14, 15, 30);   // local time
const date = fixed;

// ---------- names ----------
check('the name carries the date and time',
  shotName(date) === 'darkblood-20261210-141530.png', shotName(date));
check('the extension is png', /\.png$/.test(shotName(date)));

// ---------- the default folder ----------
check('the default folder is Pictures/darkblood',
  defaultShotDir(path, '/home/noah') === path.join('/home/noah', 'Pictures', 'darkblood'));

// ---------- save ----------
{
  const fs = makeFs();
  const copied = [];
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const image = { toPNG: () => png };
  const dir = path.join('/home/noah', 'Pictures', 'darkblood');
  const r = saveShot({ image, dir, date, fs, clipboard: { writeImage: (i) => copied.push(i) }, path });
  check('the folder is created', fs.made.includes(dir));
  check('the file is written in that folder', r.file === path.join(dir, 'darkblood-20261210-141530.png'));
  check('the PNG bytes reach the disk', fs.written.length === 1 && fs.written[0].b.equals(png));
  check('the image is copied to the clipboard', copied.length === 1 && copied[0] === image);
  check('the byte count is reported', r.bytes === png.length);
}

// ---------- two shots in the same second do not overwrite ----------
{
  const dir = '/tmp/round;';
  const first = path.join(dir, 'darkblood-20261210-141530.png');
  const fs = makeFs([first]);
  const png = Buffer.from([1, 2, 3]);
  const r = saveShot({ image: { toPNG: () => png }, dir, date, fs, clipboard: { writeImage() {} }, path });
  check('a second shot gets a -2 suffix', r.name === 'darkblood-20261210-141530-2.png', r.name);
  check('the second shot is still in the same folder', r.file === path.join(dir, r.name));
}

// ---------- failures are clear ----------
{
  const fs = makeFs();
  let msg = '';
  try {
    saveShot({ image: { toPNG: () => Buffer.alloc(0) }, dir: '/tmp/x', date, fs, clipboard: {}, path });
  } catch (e) { msg = e.message; }
  check('an empty capture is refused', /empty/.test(msg), msg);
  msg = '';
  try {
    saveShot({ image: null, dir: '/tmp/x', date, fs, clipboard: {}, path });
  } catch (e) { msg = e.message; }
  check('a missing image is refused', /no image/.test(msg), msg);
}

console.log(fail ? `\n${fail} check(s) failed` : '\nall checks passed');
process.exit(fail ? 1 : 0);
