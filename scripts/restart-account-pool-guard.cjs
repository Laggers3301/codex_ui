const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WORKER_FLAG = '--account-pool-independent-worker';
const BACKEND_UNIT = 'codex-account-pool-4576.service';

function leafCgroupUnit(cgroupText) {
  for (const line of String(cgroupText).split('\n')) {
    const separator = line.indexOf('::');
    if (separator < 0) continue;
    const parts = line.slice(separator + 2).split('/').filter(Boolean);
    if (parts.length) return parts.at(-1);
  }
  return null;
}

function isIndependentSystemdService(cgroupText) {
  const unit = leafCgroupUnit(cgroupText);
  return Boolean(unit?.endsWith('.service') && unit !== BACKEND_UNIT && !unit.startsWith('user@'));
}

function handoffCommand({ root, scriptPath, argv, unitName, nodeExecutable }) {
  return [
    '--user',
    '--collect',
    '--wait',
    '--service-type=exec',
    `--unit=${unitName}`,
    '--property=MemoryMax=256M',
    '--property=CPUQuota=20%',
    `--working-directory=${root}`,
    '/usr/bin/flock',
    '--exclusive',
    '--nonblock',
    '--no-fork',
    path.join(root, 'data/backend/deployment.lock'),
    nodeExecutable,
    scriptPath,
    WORKER_FLAG,
    ...argv.filter(value => value !== WORKER_FLAG),
  ];
}

function ensureIndependentSystemdService({
  root,
  scriptPath,
  argv = process.argv.slice(2),
  nodeExecutable = process.execPath,
  cgroupText = fs.readFileSync('/proc/self/cgroup', 'utf8'),
} = {}) {
  if (isIndependentSystemdService(cgroupText)) return false;
  if (argv.includes(WORKER_FLAG)) {
    throw new Error('Account-pool restart worker is not running in an independent systemd service');
  }

  const unitName = `codex-pool-deploy-${Date.now()}-${process.pid}.service`;
  const systemdArgs = handoffCommand({ root, scriptPath, argv, unitName, nodeExecutable });
  console.log(JSON.stringify({ event: 'deployment_handoff', unit: unitName }));
  execFileSync('/usr/bin/systemd-run', systemdArgs, {
    cwd: root,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  console.log(JSON.stringify({ event: 'deployment_handoff_complete', unit: unitName }));
  return true;
}

module.exports = {
  BACKEND_UNIT,
  WORKER_FLAG,
  ensureIndependentSystemdService,
  handoffCommand,
  isIndependentSystemdService,
  leafCgroupUnit,
};
