const { app, BrowserWindow, ipcMain, dialog, shell, nativeImage } = require('electron');
const path = require('path');
const fsp = require('fs').promises;
const { execFile } = require('child_process');

// Track every child process we spawn so the app can guarantee they are all
// terminated on shutdown. Without this, a lingering child (or its still-open
// stdio pipes) can keep the process/event loop alive after the window closes.
const activeChildren = new Set();

// Kill any child processes still running. Called on shutdown so no orphaned
// helper processes are left behind in memory.
function killActiveChildren() {
  for (const child of activeChildren) {
    try { child.kill(); } catch (e) { /* already gone */ }
  }
  activeChildren.clear();
}

// Tell Windows Explorer to refresh the given directories. Node's fs operations
// don't always fire a shell change notification, so already-open Explorer windows
// can miss a move/copy until the user presses F5. SHChangeNotify forces the update.
// Fire-and-forget: never blocks the user-facing result.
function notifyExplorer(dirs) {
  if (process.platform !== 'win32') return;
  const unique = [...new Set((dirs || []).filter(Boolean))];
  if (!unique.length) return;
  const arr = unique.map(d => "'" + String(d).replace(/'/g, "''") + "'").join(',');
  const ps =
    "$s='[DllImport(\"shell32.dll\")]public static extern void SHChangeNotify(int e,int f,IntPtr a,IntPtr b);';" +
    "$t=Add-Type -MemberDefinition $s -Name N -Namespace W -PassThru;" +
    "foreach($p in @(" + arr + ")){" +
      "$h=[Runtime.InteropServices.Marshal]::StringToHGlobalUni($p);" +
      "$t::SHChangeNotify(0x1000,0x1005,$h,[IntPtr]::Zero);" +   // SHCNE_UPDATEDIR, SHCNF_PATHW|SHCNF_FLUSH
      "[Runtime.InteropServices.Marshal]::FreeHGlobal($h)}";
  try {
    // stdio: 'ignore' so no stdout/stderr pipes are held open by the parent
    // (open pipes keep the event loop alive and delay a clean exit).
    const child = execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps],
      { windowsHide: true, stdio: 'ignore' }
    );
    activeChildren.add(child);
    child.on('error', () => {});
    child.on('exit', () => activeChildren.delete(child));
    child.unref();
  } catch (e) { /* best-effort refresh */ }
}

// 1x1 transparent PNG — minimal valid drag icon (Windows shows its own copy/move cursor).
const DRAG_ICON = nativeImage.createFromDataURL(
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
);

// Archives we cannot look inside. Reported as an issue so the user knows the
// documents in them were NOT checked, instead of silently counting as missing.
const UNSUPPORTED_ARCHIVE = /\.(7z|rar|tar|gz|tgz|bz2|xz|alz|egg|iso)$/i;

// Guard rails for a scan. Without them, picking a huge tree (or the drive root)
// exhausts file handles — and a failed readdir silently drops a whole folder,
// which shows up as documents being "없음". That is the worst failure this app
// can have, so the scan is bounded instead.
const MAX_CONCURRENT_IO = 48;   // open handles in flight
const MAX_DEPTH = 24;           // protects against junction loops
const MAX_FILES = 200000;       // beyond this the scan reports truncation

// Run at most `max` async operations at a time. Only leaf I/O is queued here —
// never a recursive walk — so a parent can't hold a slot while waiting on a
// child and deadlock the queue.
function createLimiter(max) {
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < max && queue.length) {
      const job = queue.shift();
      active++;
      job.fn().then(job.resolve, job.reject).finally(() => { active--; pump(); });
    }
  };
  return (fn) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); pump(); });
}
const limitIO = createLimiter(MAX_CONCURRENT_IO);

// ---- Read filenames inside a .zip by parsing its central directory (no decompression) ----
// Returns { entries: [{ name, size }] } on success, or { entries: [], error } so the
// caller can tell the user which archives could not be inspected.
async function listZipEntries(filePath) {
  let fh;
  try {
    fh = await limitIO(() => fsp.open(filePath, 'r'));
    const { size } = await fh.stat();
    if (!size) return { entries: [], error: 'empty-zip' };

    const tailLen = Math.min(size, 65557); // 22 (EOCD) + 65535 max comment
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) { eocd = i; break; }
    }
    if (eocd < 0) return { entries: [], error: 'not-zip' };

    const entryCount = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    // ZIP64 markers: the real values live in a ZIP64 record we don't parse.
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || entryCount === 0xffff) {
      return { entries: [], error: 'zip64' };
    }

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);

    const utf8 = new TextDecoder('utf-8');
    let euckr = null;
    try { euckr = new TextDecoder('euc-kr'); } catch (e) { /* ICU may lack euc-kr */ }

    const entries = [];
    let p = 0;
    for (let i = 0; i < entryCount; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) break;
      const flags = cd.readUInt16LE(p + 8);
      const uncompressed = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const nameBuf = cd.subarray(p + 46, p + 46 + nameLen);
      const isUtf8 = (flags & 0x800) !== 0;
      entries.push({
        name: (isUtf8 || !euckr) ? utf8.decode(nameBuf) : euckr.decode(nameBuf),
        size: uncompressed === 0xffffffff ? -1 : uncompressed,
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { entries };
  } catch (e) {
    return { entries: [], error: 'unreadable' };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// ---- Read all files under a folder (recursive) + expand zip filenames ----
// Each file carries its byte size and mtime so the UI can flag 0-byte documents,
// which otherwise count as "present" while being worthless.
async function readFolder(dirPath) {
  const name = path.basename(dirPath);
  const files = [];
  const issues = [];

  let truncated = false;

  // Process directory entries concurrently (I/O-bound) instead of one-by-one,
  // but through limitIO so the whole scan never outruns the OS handle table.
  async function walk(cur, relPrefix, depth) {
    if (truncated) return;
    if (depth > MAX_DEPTH) { issues.push({ path: relPrefix, reason: 'too-deep' }); return; }
    let entries;
    try { entries = await limitIO(() => fsp.readdir(cur, { withFileTypes: true })); }
    catch (e) { issues.push({ path: relPrefix, reason: 'unreadable-dir' }); return; }
    const tasks = [];
    for (const ent of entries) {
      if (files.length >= MAX_FILES) { truncated = true; break; }
      const full = path.join(cur, ent.name);
      const rel = relPrefix + '/' + ent.name;
      // Dirent reports a junction/symlink as a link, not a directory, so loops
      // are already excluded here; MAX_DEPTH covers anything exotic.
      if (ent.isDirectory()) {
        // A folder is an entry in its own right: keywords can ask for one
        // (e.g. "사진:폴더"). size -3 marks it so nothing tries to stat it.
        files.push({ name: ent.name, path: rel, abs: full, size: -3, isDir: true });
        tasks.push(walk(full, rel, depth + 1));
      } else if (ent.isFile()) {
        // No stat here. Reading the directory costs almost nothing; asking the
        // filesystem for each file's size costs ~12x more, and only the handful
        // of files that end up matching a keyword ever need it. The renderer
        // fills those in afterwards via 'stat-files'. -1 means "not looked up".
        files.push({ name: ent.name, path: rel, abs: full, size: -1 });
        if (/\.zip$/i.test(ent.name)) {
          tasks.push((async () => {
            const res = await listZipEntries(full);
            if (res.error) { issues.push({ path: rel, reason: res.error }); return; }
            for (const zn of res.entries) {
              if (zn.name.endsWith('/')) continue;
              const base = zn.name.split('/').pop();
              // zip-internal file: abs points to the containing .zip on disk
              // zip entries already carry their size in the archive index.
              if (base) files.push({ name: base, path: rel + '/' + zn.name, fromZip: true, abs: full, size: zn.size });
            }
          })());
        } else if (UNSUPPORTED_ARCHIVE.test(ent.name)) {
          issues.push({ path: rel, reason: 'unsupported-archive' });
        }
      }
    }
    await Promise.all(tasks);
  }

  await walk(dirPath, name, 1);
  if (truncated) issues.push({ path: name, reason: 'truncated' });
  return { name, fullPath: dirPath, files, issues };
}

async function pathExists(p) {
  try { await fsp.access(p); return true; } catch (e) { return false; }
}

async function isDirPath(p) {
  try { return (await fsp.lstat(p)).isDirectory(); } catch (e) { return false; }
}

// Copy a file or a whole folder. Never overwrites: the caller picked a free name.
async function copyPath(src, dest) {
  if (await isDirPath(src)) await fsp.cp(src, dest, { recursive: true, errorOnExist: true, force: false });
  else await fsp.copyFile(src, dest);
}

// Move a file or a whole folder. rename() handles both on one volume; across
// volumes it fails with EXDEV, so copy first and only then drop the original.
async function movePath(src, dest) {
  try {
    await fsp.rename(src, dest);
    return;
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
  }
  await copyPath(src, dest);
  if (!(await pathExists(dest))) throw new Error('복사본을 만들지 못해 원본을 그대로 두었습니다');
  if (await isDirPath(src)) await fsp.rm(src, { recursive: true });
  else await fsp.unlink(src);
}
// Return a non-colliding destination path: "name.ext" -> "name (1).ext" ...
async function uniqueDest(dest) {
  if (!(await pathExists(dest))) return dest;
  const dir = path.dirname(dest);
  const ext = path.extname(dest);
  const stem = path.basename(dest, ext);
  let n = 1, candidate;
  do { candidate = path.join(dir, `${stem} (${n})${ext}`); n++; } while (await pathExists(candidate));
  return candidate;
}

// Strip everything Windows forbids in a filename so a rename can never escape
// its directory or produce an unopenable file.
function sanitizeName(raw) {
  let s = String(raw || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\x00-\x1f]/g, '')
    .trim()
    .replace(/[. ]+$/, '');            // Windows drops trailing dots/spaces
  if (/^\.+$/.test(s)) s = '';         // "." / ".." are not names
  return s.slice(0, 200);
}

let win = null;
function createWindow() {
  win = new BrowserWindow({
    width: 1320,
    height: 900,
    // Below this the sidebar + table layout stops being usable.
    minWidth: 900,
    minHeight: 560,
    title: '필수 서류 체크',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    // Show the window only once the first paint is ready. Otherwise Windows
    // puts up an empty white frame for a second while Electron boots, which
    // reads as the app being slow.
    show: false,
    backgroundColor: '#0b3d29',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile('index.html');
  win.once('ready-to-show', () => { if (win) win.show(); });
  // Safety net: if that event somehow never fires, don't leave a hidden window.
  setTimeout(() => { if (win && !win.isVisible()) win.show(); }, 4000).unref();
  // A file dropped outside the app's own drop handler would otherwise navigate
  // the window away from the UI, which looks like a crash to the user.
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // Release the reference to the destroyed window so it can be garbage-collected
  // and window-all-closed fires cleanly.
  win.on('closed', () => { win = null; });
}

// Choose folders only — the scan is a separate call so the renderer can show
// progress for it without covering the native picker.
ipcMain.handle('pick-folders', async (evt, mode) => {
  const properties = mode === 'subfolders'
    ? ['openDirectory']
    : ['openDirectory', 'multiSelections'];
  const title = mode === 'subfolders'
    ? '하위 폴더를 불러올 상위 폴더 선택'
    : '확인할 폴더 선택 (여러 개 가능)';

  const res = await dialog.showOpenDialog(win, { title, properties });
  if (res.canceled || !res.filePaths.length) return { canceled: true, paths: [] };

  if (mode !== 'subfolders') return { canceled: false, paths: res.filePaths };

  const parent = res.filePaths[0];
  let subdirs = [];
  try {
    subdirs = (await fsp.readdir(parent, { withFileTypes: true })).filter(e => e.isDirectory());
  } catch (e) {
    // Distinguish "nothing inside" from "couldn't look inside" — the old code
    // reported a permission error as if the folder were empty.
    return { canceled: false, paths: [], note: 'unreadable-parent', detail: e.message };
  }
  if (!subdirs.length) return { canceled: false, paths: [], note: 'no-subfolders' };
  return { canceled: false, paths: subdirs.map(d => path.join(parent, d.name)) };
});

// Add folders by absolute path (used by drag & drop and by session restore).
// Non-directories are reported back so the UI can explain what was ignored.
ipcMain.handle('add-paths', async (evt, paths) => {
  const list = [...new Set((paths || []).filter(Boolean))];
  const dirs = [];
  const skipped = [];
  for (const p of list) {
    try {
      const st = await fsp.stat(p);
      if (st.isDirectory()) dirs.push(p);
      else skipped.push(path.basename(p));
    } catch (e) { skipped.push(path.basename(p)); }
  }
  const folders = await Promise.all(dirs.map(d => readFolder(d)));
  return { folders, skipped };
});

// Open a folder (or reveal a file) in Windows Explorer.
ipcMain.handle('open-path', async (evt, target) => {
  if (!target) return 'no-path';
  const err = await shell.openPath(target);
  return err || 'ok';
});

// Native drag-out: drag the given real files into Explorer (move/copy decided by OS + modifier key).
ipcMain.on('start-drag', (evt, files) => {
  const list = (files || []).filter(Boolean);
  if (!list.length) return;
  try {
    evt.sender.startDrag({
      files: list,           // multiple files
      file: list[0],         // fallback for single
      icon: DRAG_ICON,
    });
  } catch (e) { /* ignore invalid drag */ }
});

// Move or copy the given files into a destination folder chosen by the user.
ipcMain.handle('transfer-files', async (evt, payload) => {
  const mode = payload && payload.mode === 'move' ? 'move' : 'copy';
  const list = [...new Set((payload && payload.files || []).filter(Boolean))];
  if (!list.length) return { canceled: true };

  const res = await dialog.showOpenDialog(win, {
    title: mode === 'move' ? '이동할 대상 폴더 선택' : '복사할 대상 폴더 선택',
    buttonLabel: mode === 'move' ? '여기로 이동' : '여기로 복사',
    properties: ['openDirectory'],
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  const destDir = res.filePaths[0];

  let ok = 0, fail = 0, skipped = 0;
  const errors = [];
  const moved = [];
  for (const src of list) {
    try {
      const base = path.basename(src);
      const target = path.join(destDir, base);
      if (path.resolve(src) === path.resolve(target)) { skipped++; continue; } // same location
      const dest = await uniqueDest(target);
      if (mode === 'move') await movePath(src, dest);
      else await copyPath(src, dest);
      if (mode === 'move') moved.push({ from: src, to: dest });
      ok++;
    } catch (e) {
      fail++;
      errors.push(path.basename(src) + ': ' + e.message);
    }
  }

  // Refresh Explorer: the destination always changed; for a move, source folders did too.
  const dirsToNotify = [destDir];
  if (mode === 'move') for (const src of list) dirsToNotify.push(path.dirname(src));
  notifyExplorer(dirsToNotify);

  // Only a move is offered as undoable. A copy leaves the originals in place,
  // so "undoing" it would mean deleting files — not something to do on one click.
  setUndo(moved.length ? { label: `${moved.length}개 이동`, items: moved } : null);

  return { canceled: false, mode, destDir, ok, fail, skipped, errors, undoable: moved.length > 0 };
});

// Rename files in place. items: [{ abs, newName }] — newName is a bare filename.
ipcMain.handle('rename-files', async (evt, payload) => {
  const items = (payload && payload.items || []).filter(it => it && it.abs && it.newName);
  if (!items.length) return { canceled: true };

  let ok = 0, fail = 0, skipped = 0;
  const errors = [];
  const dirs = new Set();
  const renamed = [];
  for (const it of items) {
    try {
      const dir = path.dirname(it.abs);
      const safe = sanitizeName(it.newName);
      if (!safe) { fail++; errors.push(path.basename(it.abs) + ': 새 이름이 비어 있습니다'); continue; }
      const target = path.join(dir, safe);
      if (path.resolve(target) === path.resolve(it.abs)) { skipped++; continue; }
      const dest = await uniqueDest(target);
      await fsp.rename(it.abs, dest);
      renamed.push({ from: it.abs, to: dest });
      dirs.add(dir);
      ok++;
    } catch (e) {
      fail++;
      errors.push(path.basename(it.abs) + ': ' + e.message);
    }
  }
  notifyExplorer([...dirs]);
  setUndo(renamed.length ? { label: `파일 ${renamed.length}개 이름변경`, items: renamed } : null);
  return { canceled: false, ok, fail, skipped, errors, undoable: renamed.length > 0 };
});

// ---- Undo for the last move / rename ----
// These are the two operations that change files the user already had. Keeping
// one step of undo turns a mis-typed rename pattern from a disaster into a click.
let lastUndoable = null;        // { label, items: [{ from, to }] }
function setUndo(op) { lastUndoable = op; }

ipcMain.handle('get-undo', async () => (
  lastUndoable ? { label: lastUndoable.label, count: lastUndoable.items.length } : null
));

ipcMain.handle('undo-last', async () => {
  if (!lastUndoable) return { ok: 0, fail: 0, skipped: 0, errors: [], nothing: true };
  const { items, label } = lastUndoable;
  lastUndoable = null;          // consume it even if some steps fail

  let ok = 0, fail = 0, skipped = 0;
  const errors = [];
  const dirs = new Set();
  // Reverse order so a sequence that reused names unwinds cleanly.
  for (const it of [...items].reverse()) {
    try {
      if (!(await pathExists(it.to))) { skipped++; continue; }   // already gone/moved on
      const dest = await uniqueDest(it.from);                    // never clobber a new file
      await movePath(it.to, dest);
      dirs.add(path.dirname(it.to));
      dirs.add(path.dirname(it.from));
      ok++;
    } catch (e) {
      fail++;
      errors.push(path.basename(it.to) + ': ' + e.message);
    }
  }
  notifyExplorer([...dirs]);
  return { ok, fail, skipped, errors, label };
});

// Look up sizes for specific files. The scan deliberately skips this, so the
// renderer asks only for the files a keyword actually matched.
// -2 means "looked up and failed" so the renderer stops retrying it.
ipcMain.handle('stat-files', async (evt, paths) => {
  const list = [...new Set((paths || []).filter(Boolean))].slice(0, 50000);
  const out = {};
  await Promise.all(list.map(p => limitIO(async () => {
    try { out[p] = (await fsp.stat(p)).size; }
    catch (e) { out[p] = -2; }
  })));
  return out;
});

// Re-scan a folder (used to refresh the table after a move).
ipcMain.handle('read-folder', async (evt, fullPath) => {
  try { return await readFolder(fullPath); } catch (e) { return null; }
});

// ---- Small JSON store in userData, so presets and the last session survive
// restarts even though the app ships as a single portable .exe ----
const STORE_KEYS = new Set(['presets', 'session']);
function storePath(key) {
  return STORE_KEYS.has(key) ? path.join(app.getPath('userData'), key + '.json') : null;
}

ipcMain.handle('store-get', async (evt, key) => {
  const p = storePath(key);
  if (!p) return null;
  try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch (e) { return null; }
});

ipcMain.handle('store-set', async (evt, key, value) => {
  const p = storePath(key);
  if (!p) return false;
  try {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, JSON.stringify(value), 'utf8');
    return true;
  } catch (e) { return false; }
});

// Write arbitrary bytes to a user-chosen location (Excel/CSV export).
ipcMain.handle('save-file', async (evt, payload) => {
  const res = await dialog.showSaveDialog(win, {
    title: '저장 위치 선택',
    defaultPath: (payload && payload.defaultName) || 'export.xlsx',
    filters: (payload && payload.filters) || undefined,
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  try {
    await fsp.writeFile(res.filePath, Buffer.from(payload.data));
    notifyExplorer([path.dirname(res.filePath)]);
    return { canceled: false, filePath: res.filePath };
  } catch (e) {
    return { canceled: false, error: e.message };
  }
});

// Keyword-set backup: write/read a JSON file the user picks, so sets can move
// between PCs (userData does not travel with the portable .exe).
ipcMain.handle('export-json', async (evt, payload) => {
  const res = await dialog.showSaveDialog(win, {
    title: '키워드 세트 내보내기',
    defaultPath: (payload && payload.defaultName) || '키워드세트.json',
    filters: [{ name: 'JSON', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return { canceled: true };
  try {
    await fsp.writeFile(res.filePath, JSON.stringify(payload && payload.data, null, 2), 'utf8');
    return { canceled: false, filePath: res.filePath };
  } catch (e) {
    return { canceled: false, error: e.message };
  }
});

ipcMain.handle('import-json', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: '키워드 세트 가져오기',
    filters: [{ name: 'JSON', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return { canceled: true };
  try {
    return { canceled: false, data: JSON.parse(await fsp.readFile(res.filePaths[0], 'utf8')) };
  } catch (e) {
    return { canceled: false, error: e.message };
  }
});

// Only one copy of the app may run. Double-clicking the portable .exe again
// would otherwise open a second window whose session writes fight the first's.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });
  app.whenReady().then(createWindow);
}

// When the last window is closed, quit the app. On Windows/Linux this must
// terminate the whole process (no menu-bar-resident behaviour like macOS).
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });

// Clean up all spawned resources before the process exits, so no child
// processes or destroyed windows are left behind in memory.
app.on('before-quit', () => {
  killActiveChildren();
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.destroy(); } catch (e) { /* already destroyed */ }
  }
});

// Safety net: guarantee the process actually terminates. If something (a hung
// child, a stuck handle) keeps the event loop alive after quit begins, force a
// hard exit so the process never lingers in memory.
app.on('will-quit', () => {
  killActiveChildren();
  setTimeout(() => app.exit(0), 2000).unref();
});
