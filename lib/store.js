// Small helpers for the files that hold what the browser remembers:
// bookmarks, history, the session, settings.
//
// A plain fs.writeFileSync can be cut in half by a crash or a full disk, and
// a half-written file reads back as "nothing was ever saved". Every write
// therefore goes to a temporary file that is renamed over the target: the
// rename is atomic, so what is on disk is always either the previous good
// file or the new one, never a mixture. The previous copy is kept next to it
// as .bak and is used when the main file turns out to be empty or broken.
const fs = require('fs');

const writeFileAtomic = (file, data) => {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, file);
};

const writeFileAtomicKeepBackup = (file, data) => {
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, file + '.bak');
  } catch {}
  writeFileAtomic(file, data);
};

// fallback is returned when there is no file, and also when the file is
// unreadable, empty or not valid JSON
const readJsonFile = (file, fallback) => {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) throw new Error('empty file');
    return JSON.parse(text);
  } catch {}
  try {
    const text = fs.readFileSync(file + '.bak', 'utf8');
    if (text.trim()) return JSON.parse(text);
  } catch {}
  return fallback;
};

// Explicit privacy erasure must not retain any previous or interrupted copy.
const removeFileCopies = (file) => {
  for (const suffix of ['.bak', '.tmp', '']) fs.rmSync(file + suffix, { force: true });
};

const serializeFileOperations = () => {
  let pending = Promise.resolve();
  return (operation) => {
    const complete = pending.then(operation);
    pending = complete.catch(() => {});
    return complete;
  };
};

module.exports = { writeFileAtomic, writeFileAtomicKeepBackup, readJsonFile, removeFileCopies, serializeFileOperations };
