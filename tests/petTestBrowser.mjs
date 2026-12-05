import { chromium, webkit } from '@playwright/test';
import path from 'node:path';

export function launchPetTestBrowser(engine) {
  if (engine !== 'webkit') return chromium.launch({ executablePath: '/home/example-user/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome', headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  if (!process.env.PET_WEBKIT_LIB_DIR) return webkit.launch({ headless: true });
  // A private extraction of Ubuntu browser dependencies lets these tests run
  // without sudo or changing libraries used by the production services.
  const bundle = path.join(path.dirname(webkit.executablePath()), 'minibrowser-wpe');
  return webkit.launch({
    headless: true,
    executablePath: path.join(bundle, 'bin/MiniBrowser'),
    env: { ...process.env,
      LD_LIBRARY_PATH: [process.env.PET_WEBKIT_LIB_DIR, path.join(bundle, 'lib'), path.join(bundle, 'sys/lib')].join(':'),
      WEBKIT_EXEC_PATH: path.join(bundle, 'bin'),
      WEBKIT_INJECTED_BUNDLE_PATH: path.join(bundle, 'lib'),
      WEBKIT_INSPECTOR_RESOURCES_PATH: path.join(bundle, 'share'),
      WEBKIT_FORCE_COMPLEX_TEXT: '1',
    },
  });
}
