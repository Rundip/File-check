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

// ---- Read filenames inside a .zip by parsing its central directory (no decompression) ----
async function listZipEntries(filePath) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const { size } = await fh.stat();
    if (!size) return null;

    const tailLen = Math.min(size, 65557); // 22 (EOCD) + 65535 max comment
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);

    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) { eocd = i; break; }
    }
    if (eocd < 0) return null;

    const entryCount = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff) return null; // ZIP64 unsupported

    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);

    const utf8 = new TextDecoder('utf-8');
    let euckr = null;
    try { euckr = new TextDecoder('euc-kr'); } catch (e) { /* ICU may lack euc-kr */ }

    const names = [];
    let p = 0;
    for (let i = 0; i < entryCount; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) break;
      const flags = cd.readUInt16LE(p + 8);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const nameBuf = cd.subarray(p + 46, p + 46 + nameLen);
      const isUtf8 = (flags & 0x800) !== 0;
      names.push((isUtf8 || !euckr) ? utf8.decode(nameBuf) : euckr.decode(nameBuf));
      p += 46 + nameLen + extraLen + commentLen;
    }
    return names;
  } catch (e) {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

// ---- Read all files under a folder (recursive) + expand zip filenames ----
async function readFolder(dirPath) {
  const name = path.basename(dirPath);
  const files = [];

  // Process directory entries concurrently (I/O-bound) instead of one-by-one.
  async function walk(cur, relPrefix) {
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); }
    catch (e) { return; }
    const tasks = [];
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = relPrefix + '/' + ent.name;
      if (ent.isDirectory()) {
        tasks.push(walk(full, rel));
      } else if (ent.isFile()) {
        files.push({ name: ent.name, path: rel, abs: full });
        if (/\.zip$/i.test(ent.name)) {
          tasks.push((async () => {
            const zipNames = await listZipEntries(full);
            if (zipNames) {
              for (const zn of zipNames) {
                if (zn.endsWith('/')) continue;
                const base = zn.split('/').pop();
                // zip-internal file: abs points to the containing .zip on disk
                if (base) files.push({ name: base, path: rel + '/' + zn, fromZip: true, abs: full });
              }
            }
          })());
        }
      }
    }
    await Promise.all(tasks);
  }

  await walk(dirPath, name);
  return { name, fullPath: dirPath, files };
}

async function pathExists(p) {
  try { await fsp.access(p); return true; } catch (e) { return false; }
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

let win = null;
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 900,
    title: '필수 서류 체크 프로그램',
    icon: path.join(__dirname, 'build', 'icon.ico'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile('index.html');
  // Release the reference to the destroyed window so it can be garbage-collected
  // and window-all-closed fires cleanly.
  win.on('closed', () => { win = null; });
}

ipcMain.handle('pick-folders', async (evt, mode) => {
  const properties = mode === 'subfolders'
    ? ['openDirectory']
    : ['openDirectory', 'multiSelections'];
  const title = mode === 'subfolders'
    ? '하위 폴더를 불러올 상위 폴더 선택'
    : '확인할 폴더 선택 (여러 개 가능)';

  const res = await dialog.showOpenDialog(win, { title, properties });
  if (res.canceled || !res.filePaths.length) return { canceled: true, folders: [] };

  let folders = [];
  if (mode === 'subfolders') {
    const parent = res.filePaths[0];
    let subdirs = [];
    try {
      subdirs = (await fsp.readdir(parent, { withFileTypes: true })).filter(e => e.isDirectory());
    } catch (e) { /* ignore */ }
    if (!subdirs.length) return { canceled: false, folders: [], note: 'no-subfolders' };
    // Scan all subfolders in parallel for speed.
    folders = await Promise.all(subdirs.map(d => readFolder(path.join(parent, d.name))));
  } else {
    folders = await Promise.all(res.filePaths.map(fp => readFolder(fp)));
  }
  return { canceled: false, folders };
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
  for (const src of list) {
    try {
      const base = path.basename(src);
      const target = path.join(destDir, base);
      if (path.resolve(src) === path.resolve(target)) { skipped++; continue; } // same location
      const dest = await uniqueDest(target);
      if (mode === 'move') {
        try {
          await fsp.rename(src, dest);
        } catch (e) {
          if (e.code === 'EXDEV') { await fsp.copyFile(src, dest); await fsp.unlink(src); }
          else throw e;
        }
      } else {
        await fsp.copyFile(src, dest);
      }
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

  return { canceled: false, mode, destDir, ok, fail, skipped, errors };
});

// Re-scan a folder (used to refresh the table after a move).
ipcMain.handle('read-folder', async (evt, fullPath) => {
  try { return await readFolder(fullPath); } catch (e) { return null; }
});

app.whenReady().then(createWindow);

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
