// Disposable Windows CLI fixture. All external tools are intercepted in this
// child process. The archive format is JSON so a test can change one member.
const fs = require('node:fs');
const path = require('node:path');
const child = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const { FAIL, REVISION } = process.env;
const { version } = JSON.parse(fs.readFileSync('package.json'));
const targetDirectory = path.resolve('custom-target');
const log = (...record) => fs.appendFileSync('trace.jsonl', JSON.stringify(record) + '\n');
const artifact = (file) => fs.readFileSync(file, 'utf8');

Object.defineProperty(process, 'platform', { value: 'win32' });
child.spawnSync = (tool, args) => {
  if (tool !== 'git') throw new Error('unexpected process: ' + tool);
  if (args[0] === 'rev-parse')
    return { status: 0, stdout: args[1] === 'HEAD' ? REVISION : 'c'.repeat(40) };
  if (args[0] === 'status') return { status: 0, stdout: ' M source.txt\n' };
  if (args[0] === 'diff') return { status: 0, stdout: fs.readFileSync('source.txt') };
  if (args[0] === 'ls-files') return { status: 0, stdout: Buffer.alloc(0) };
  throw new Error('unexpected git call: ' + args);
};
child.execFileSync = (tool, args, options) => {
  const value = (key) => args[args.indexOf(key) + 1];
  if (tool === 'cargo' && args[0] === 'metadata')
    return JSON.stringify({ target_directory: targetDirectory });
  if (tool === process.execPath && args[0].endsWith('prepare-sidecars.js')) return '';
  if (tool === process.execPath && args[1] === 'build') {
    const target = value('--target');
    const arch = target.startsWith('x86') ? 'x64' : 'arm64';
    const output = path.join(targetDirectory, target, 'release');
    const nsis = path.join(output, 'bundle', 'nsis');
    fs.mkdirSync(nsis, { recursive: true });
    const executable = path.join(output, 'rosi.exe');
    const channel = options.env.ROSI_DISTRIBUTION_CHANNEL;
    fs.writeFileSync(executable, [channel, arch, version, REVISION].join('-'));
    for (const name of ['yt-dlp', 'ffmpeg', 'ffprobe']) {
      const file = path.join(output, 'rosi-' + name + '.exe');
      if (FAIL === 'no-runtime' && name === 'ffmpeg') fs.rmSync(file, { force: true });
      else fs.writeFileSync(file, 'loose ' + name);
    }
    fs.writeFileSync(path.join(output, 'unrelated.exe'), 'unsigned');
    fs.writeFileSync(path.join(nsis, 'ROSI_4.0.0_x64-setup.exe'), 'old');
    if (args.includes('--bundles') && FAIL !== 'no-installer')
      fs.writeFileSync(
        path.join(nsis, 'ROSI_' + version + '_' + arch + '-setup.exe'),
        'tauri-signed'
      );
    if (FAIL === 'edit-during-build') fs.writeFileSync('source.txt', 'changed');
    return (
      JSON.stringify({
        reason: 'compiler-artifact',
        target: { name: 'rosi', kind: ['bin'] },
        executable,
      }) + '\n'
    );
  }
  if (tool === 'powershell.exe') {
    const script = path.basename(value('-File'));
    if (!args.includes('-FilePath')) throw new Error('unexpected directory verification');
    const file = value('-FilePath');
    if (script === 'windows-artifact-sign.ps1') {
      log('sign', file);
      fs.appendFileSync(file, '-signed');
    } else if (script === 'verify-windows-authenticode.ps1') {
      log('verify', file);
      if (!artifact(file).endsWith('-signed') || FAIL === 'bad-signature')
        throw new Error('invalid signature');
      if (path.basename(file) === 'rosi.exe' && value('-ExpectedVersion') !== version)
        throw new Error('missing PE version check');
    } else throw new Error('unexpected PowerShell script: ' + script);
    return '';
  }
  if (tool === 'where.exe') return 'makeappx.exe';
  if (tool !== 'makeappx.exe') throw new Error('unexpected tool: ' + tool);
  const [action] = args;
  const dir = value('/d'),
    file = value('/p');
  log(action, path.basename(file), value('/bv'));
  if (action === 'pack' || action === 'bundle') {
    if (FAIL === 'missing-bundle' && action === 'bundle') return '';
    const entries = fs
      .readdirSync(dir)
      .filter((name) => fs.statSync(path.join(dir, name)).isFile());
    fs.writeFileSync(
      file,
      JSON.stringify(
        Object.fromEntries(entries.map((name) => [name, artifact(path.join(dir, name))]))
      )
    );
    if (FAIL === action && (action === 'bundle' || file.endsWith('_arm64.msix')))
      throw new Error('failed ' + action);
  } else if (action === 'unbundle' || action === 'unpack') {
    fs.mkdirSync(dir, { recursive: true });
    const entries = JSON.parse(artifact(file));
    if (action === 'unbundle') {
      if (FAIL === 'extra-package') entries['extra.msix'] = 'unrelated';
      if (FAIL === 'changed-package') entries[Object.keys(entries)[0]] += ' ';
    } else if (file.endsWith('_arm64.msix')) {
      if (FAIL === 'changed-helper') entries['rosi-ffmpeg.exe'] = 'loose ffmpeg';
      if (FAIL === 'changed-app') entries['rosi.exe'] = 'different-signed';
      if (FAIL === 'changed-manifest')
        entries['AppxManifest.xml'] = entries['AppxManifest.xml'].replace('arm64', 'x64');
    }
    for (const [name, contents] of Object.entries(entries))
      fs.writeFileSync(path.join(dir, name), contents);
  } else throw new Error('unexpected SDK call: ' + args);
  return '';
};
syncBuiltinESMExports();
