const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function runStep(label, command, args, cwd) {
  console.log(`\n=== ${label} ===`);
  const useCmdWrapper = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  const res = useCmdWrapper
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `${command} ${args.join(' ')}`], {
        cwd,
        stdio: 'inherit',
      })
    : spawnSync(command, args, {
        cwd,
        stdio: 'inherit',
      });
  if (res.error) {
    console.error(`[FAIL] ${label}: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    console.error(`[FAIL] ${label} exited with code ${res.status}`);
    process.exit(res.status || 1);
  }
}

function findPythonForPytest(pyDir) {
  const candidates = [
    path.join(pyDir, '.venv', 'Scripts', 'python.exe'),
    path.join(pyDir, '.venv', 'bin', 'python'),
  ];
  if (process.env.LOCALAPPDATA) {
    candidates.push(path.join(process.env.LOCALAPPDATA, 'Python', 'bin', 'python.exe'));
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      const check = spawnSync(cand, ['-m', 'pytest', '--version'], { cwd: pyDir, stdio: 'ignore' });
      if (check.status === 0) return { cmd: cand, args: ['-m', 'pytest'] };
    }
  }
  const direct =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', 'pytest --version'], { cwd: pyDir, stdio: 'ignore' })
      : spawnSync('pytest', ['--version'], { cwd: pyDir, stdio: 'ignore' });
  if (direct.status === 0) return { cmd: 'pytest', args: [] };

  for (const pyCmd of ['python3', 'python', 'py']) {
    const check = spawnSync(pyCmd, ['-m', 'pytest', '--version'], { cwd: pyDir, stdio: 'ignore' });
    if (check.status === 0) return { cmd: pyCmd, args: ['-m', 'pytest'] };
  }
  console.error('[FAIL] Could not find a Python interpreter with pytest installed.');
  process.exit(1);
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const pyDir = path.join(ROOT, 'python-services');
const pyRunner = findPythonForPytest(pyDir);

runStep('1/3 Backend Tests (npm test)', npmCmd, ['test'], path.join(ROOT, 'backend'));
runStep('2/3 Python Tests (pytest)', pyRunner.cmd, pyRunner.args, pyDir);
runStep('3/3 Frontend Build (npm run build)', npmCmd, ['run', 'build'], path.join(ROOT, 'frontend'));

console.log('\n[OK] All verification checks passed.');
