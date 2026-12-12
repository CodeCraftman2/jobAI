// Runs scripts/install-transaction.ps1 (the installer's rollback journal) against temp
// folders and throwaway registry keys under HKCU\Software\TermaxTest-*. Windows only.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync, spawn } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'install-transaction.ps1');
const win = process.platform === 'win32';
const opts = { skip: win ? false : 'Windows only (PowerShell and the registry)' };

const ns = `TermaxTest-${process.pid}-${Date.now()}`;
const regBase = `HKCU:\\Software\\${ns}`;
const keys = {
  journal: `${regBase}\\Installer`,
  marker: regBase,
  env: `${regBase}\\Environment`,
  install: `Software\\${ns}\\App`,
  uninstall: `Software\\${ns}\\Uninstall`,
};

function ps(command) {
  return spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8' });
}

function tx(mode, args = {}, stateDir) {
  const all = {
    Mode: mode,
    JournalKey: keys.journal,
    MarkerKey: keys.marker,
    EnvKey: keys.env,
    StateDir: stateDir,
    ...args,
  };
  const argv = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-NoRunOnce'];
  for (const [k, v] of Object.entries(all)) argv.push(`-${k}`, String(v));
  const r = spawnSync('powershell.exe', argv, { encoding: 'utf8' });
  return { code: r.status, out: (r.stdout || '').trim() + (r.stderr || '').trim() };
}

const regGet = (key, name) => {
  const r = ps(`(Get-ItemProperty -LiteralPath '${key}' -Name '${name}' -ErrorAction SilentlyContinue).'${name}'`);
  return (r.stdout || '').trim();
};
const regSet = (key, name, value) => ps(`if (-not (Test-Path -LiteralPath '${key}')) { New-Item -Path '${key}' -Force | Out-Null }; New-ItemProperty -LiteralPath '${key}' -Name '${name}' -Value '${value}' -PropertyType String -Force | Out-Null`);
const regExists = (key) => (ps(`Test-Path -LiteralPath '${key}'`).stdout || '').trim() === 'True';

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'termax-tx-'));
  const dir = path.join(root, 'Programs', 'Termax');
  const stateDir = path.join(root, 'state');
  const link = path.join(root, 'Desktop', 'Termax.lnk');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  return { root, dir, stateDir, link };
}

const begin = (s, extra = {}) => tx('begin', {
  Dir: s.dir, AppExe: 'Termax.exe', InstallKey: keys.install, UninstallKey: keys.uninstall, Shortcuts: s.link, ...extra,
}, s.stateDir);

test.after(() => { if (win) ps(`Remove-Item -LiteralPath '${regBase}' -Recurse -Force -ErrorAction SilentlyContinue`); });

test('installer transaction: a fresh install that fails is removed completely', opts, () => {
  const s = sandbox();
  const dataDir = path.join(s.root, 'data');
  fs.mkdirSync(dataDir);
  let r = begin(s);
  assert.equal(r.code, 0, r.out);
  assert.equal(regGet(keys.journal, 'Pending'), '1');
  assert.equal(regGet(keys.journal, 'Fresh'), '1');
  // The install starts copying, writes registry entries and a shortcut, then dies.
  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'half');
  fs.mkdirSync(path.join(s.dir, 'resources'));
  regSet(`HKCU:\\${keys.uninstall}`, 'DisplayVersion', '3.0.0');
  fs.writeFileSync(s.link, 'new link');
  const pointerDir = path.join(s.root, 'appdata-jobai');
  fs.mkdirSync(pointerDir);
  const pointer = path.join(pointerDir, 'data-location.txt');
  tx('track', { Name: 'PointerFile', Value: pointer }, s.stateDir);
  tx('track', { Name: 'PointerDirCreated', Value: pointerDir }, s.stateDir);
  tx('track', { Name: 'DataDirCreated', Value: dataDir }, s.stateDir);
  fs.writeFileSync(pointer, 'X:\\data');

  r = tx('recover', {}, s.stateDir);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.existsSync(s.dir), false, 'partial install folder removed');
  assert.equal(fs.existsSync(s.link), false, 'new shortcut removed');
  assert.equal(regExists(`HKCU:\\${keys.uninstall}`), false, 'uninstall entry removed');
  assert.equal(fs.existsSync(pointer), false, 'pointer removed');
  assert.equal(fs.existsSync(pointerDir), false, 'empty pointer folder removed');
  assert.equal(fs.existsSync(dataDir), false, 'empty data folder the wizard created is removed');
  assert.equal(regExists(keys.journal), false, 'journal cleared');
  assert.equal(tx('recover', {}, s.stateDir).out, 'nothing to recover');
});

test('installer transaction: a failed update puts the previous version back exactly', opts, () => {
  const s = sandbox();
  fs.mkdirSync(path.join(s.dir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'v2');
  fs.writeFileSync(path.join(s.dir, 'resources', 'app.asar'), 'old app');
  fs.writeFileSync(s.link, 'old link');
  regSet(`HKCU:\\${keys.uninstall}`, 'DisplayVersion', '2.0.0');
  regSet(`HKCU:\\${keys.install}`, 'InstallLocation', s.dir);

  let r = begin(s);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /previous install kept/);
  assert.deepEqual(fs.readdirSync(s.dir), [], 'the new version goes into an empty folder');
  assert.equal(fs.readFileSync(path.join(`${s.dir}.termax-backup`, 'Termax.exe'), 'utf8'), 'v2');

  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'v3 partial');
  regSet(`HKCU:\\${keys.uninstall}`, 'DisplayVersion', '3.0.0');
  fs.writeFileSync(s.link, 'new link');

  r = tx('recover', {}, s.stateDir);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(s.dir, 'Termax.exe'), 'utf8'), 'v2');
  assert.equal(fs.readFileSync(path.join(s.dir, 'resources', 'app.asar'), 'utf8'), 'old app');
  assert.equal(fs.existsSync(`${s.dir}.termax-backup`), false);
  assert.equal(regGet(`HKCU:\\${keys.uninstall}`, 'DisplayVersion'), '2.0.0', 'registry restored');
  assert.equal(fs.readFileSync(s.link, 'utf8'), 'old link', 'shortcut restored');
});

test('installer transaction: a successful update drops the backup and the journal', opts, () => {
  const s = sandbox();
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'v2');
  assert.equal(begin(s).code, 0);
  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'v3');
  const r = tx('commit', {}, s.stateDir);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(s.dir, 'Termax.exe'), 'utf8'), 'v3');
  assert.equal(fs.existsSync(`${s.dir}.termax-backup`), false);
  assert.equal(regExists(keys.journal), false);
  assert.equal(tx('recover', {}, s.stateDir).out, 'nothing to recover', 'a later run changes nothing');
});

test('installer transaction: a cut-short commit is finished, never rolled back', opts, () => {
  const s = sandbox();
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'v2');
  assert.equal(begin(s).code, 0);
  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'v3');
  regSet(keys.journal, 'Stage', 'committed'); // killed right after marking the commit
  const r = tx('recover', {}, s.stateDir);
  assert.equal(r.code, 0, r.out);
  assert.equal(fs.readFileSync(path.join(s.dir, 'Termax.exe'), 'utf8'), 'v3');
  assert.equal(fs.existsSync(`${s.dir}.termax-backup`), false);
});

test('installer transaction: the next install first undoes one that was killed', opts, () => {
  const s = sandbox();
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'Termax.exe'), 'v2');
  assert.equal(begin(s).code, 0);
  fs.writeFileSync(path.join(s.dir, 'half.dll'), 'x'); // killed here
  const r = begin(s); // a new installer run
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readdirSync(s.dir), []);
  assert.deepEqual(fs.readdirSync(`${s.dir}.termax-backup`), ['Termax.exe'], 'the original v2, not the half-installed files');
  tx('recover', {}, s.stateDir);
});

test('installer transaction: a folder with other files is never used or touched', opts, () => {
  const s = sandbox();
  fs.mkdirSync(s.dir, { recursive: true });
  fs.writeFileSync(path.join(s.dir, 'notes.txt'), 'mine');
  const r = begin(s);
  assert.equal(r.code, 3, r.out);
  assert.deepEqual(fs.readdirSync(s.dir), ['notes.txt']);
  assert.equal(regExists(keys.journal), false);
  assert.equal(begin({ ...s, dir: 'C:\\' }).code, 1, 'a drive root is refused');
});

test('installer transaction: an install folder in use is left as it was', opts, async () => {
  const s = sandbox();
  fs.mkdirSync(s.dir, { recursive: true });
  const exe = path.join(s.dir, 'Termax.exe');
  fs.writeFileSync(exe, 'v2');
  // Hold the file open without delete sharing, like a running app would.
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command',
    `$f = [IO.File]::Open('${exe}', 'Open', 'Read', 'None'); 'locked'; Start-Sleep -Seconds 20; $f.Close()`]);
  await new Promise((resolve) => holder.stdout.on('data', (d) => { if (String(d).includes('locked')) resolve(); }));
  try {
    const r = begin(s);
    assert.equal(r.code, 4, r.out);
    assert.equal(fs.existsSync(`${s.dir}.termax-backup`), false);
    assert.equal(regExists(keys.journal), false, 'no journal left behind');
  } finally {
    holder.kill();
  }
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(fs.readFileSync(exe, 'utf8'), 'v2', 'the install is untouched');
});

test('OLLAMA_ORIGINS: JobFill is added once, rolled back with the install, and removed on uninstall', opts, () => {
  const s = sandbox();
  regSet(keys.env, 'OLLAMA_ORIGINS', 'http://example.test');
  fs.mkdirSync(s.dir, { recursive: true });
  assert.equal(begin(s).code, 0);
  let r = tx('set-origins', {}, s.stateDir);
  assert.match(r.out, /^added/);
  assert.equal(regGet(keys.env, 'OLLAMA_ORIGINS'), 'http://example.test,chrome-extension://*');
  assert.equal(tx('set-origins', {}, s.stateDir).out, 'unchanged', 'never added twice');
  tx('recover', {}, s.stateDir);
  assert.equal(regGet(keys.env, 'OLLAMA_ORIGINS'), 'http://example.test', 'a failed install restores the old value');
  assert.equal(regGet(keys.marker, 'OllamaOriginsAdded'), '');

  ps(`Remove-ItemProperty -LiteralPath '${keys.env}' -Name 'OLLAMA_ORIGINS'`);
  assert.match(tx('set-origins', {}, s.stateDir).out, /^added/); // no install in progress: kept
  assert.equal(regGet(keys.env, 'OLLAMA_ORIGINS'), 'chrome-extension://*');
  r = tx('unset-origins', {}, s.stateDir);
  assert.equal(r.out, 'removed');
  assert.equal(regGet(keys.env, 'OLLAMA_ORIGINS'), '');

  regSet(keys.env, 'OLLAMA_ORIGINS', '*');
  assert.equal(tx('set-origins', {}, s.stateDir).out, 'unchanged', 'already allows every origin');
  assert.equal(tx('unset-origins', {}, s.stateDir).out, 'not added by Termax', 'a value we did not add is left alone');
  assert.equal(regGet(keys.env, 'OLLAMA_ORIGINS'), '*');
});
