const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  WORKER_FLAG,
  handoffCommand,
  isIndependentSystemdService,
  leafCgroupUnit,
} = require('./restart-account-pool-guard.cjs');

test('recognizes only the leaf independent systemd service', () => {
  const managerScope = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/codex-agent-123.scope\n';
  const sessionScope = '0::/user.slice/user-1000.slice/session-266.scope\n';
  const backendService = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/codex-account-pool-4576.service\n';
  const deployService = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/codex-pool-deploy-123.service\n';

  assert.equal(leafCgroupUnit(managerScope), 'codex-agent-123.scope');
  assert.equal(isIndependentSystemdService(managerScope), false);
  assert.equal(isIndependentSystemdService(sessionScope), false);
  assert.equal(isIndependentSystemdService(backendService), false);
  assert.equal(isIndependentSystemdService(deployService), true);
});

test('handoff command preserves arguments and adds a locked independent worker', () => {
  const root = '/srv/account-pool';
  const scriptPath = path.join(root, 'scripts/restart-account-pool.cjs');
  const command = handoffCommand({
    root,
    scriptPath,
    argv: ['--after-thread', 'thread-id', '--now', WORKER_FLAG],
    unitName: 'codex-pool-deploy-test.service',
    nodeExecutable: '/opt/node/bin/node',
  });

  assert.deepEqual(command.slice(0, 8), [
    '--user',
    '--collect',
    '--wait',
    '--service-type=exec',
    '--unit=codex-pool-deploy-test.service',
    '--property=MemoryMax=256M',
    '--property=CPUQuota=20%',
    '--working-directory=/srv/account-pool',
  ]);
  assert.deepEqual(command.slice(8), [
    '/usr/bin/flock',
    '--exclusive',
    '--nonblock',
    '--no-fork',
    '/srv/account-pool/data/backend/deployment.lock',
    '/opt/node/bin/node',
    scriptPath,
    WORKER_FLAG,
    '--after-thread',
    'thread-id',
    '--now',
  ]);
  assert.equal(command.filter(value => value === WORKER_FLAG).length, 1);
});
