// gruitlog-backend: the API behind gruitlog-bff. A thin router; each subject has
// its own module: organisations and their people (organizations/), and the
// register: stock, brews, beer, tracing (register/).
import type { Env } from './env';
import { json } from './http';
import { dispatchBackupRoute } from './backup/backup';
import { dispatchDemoRoute } from './demo/demo';
import { dispatchInstallerActivityRoute } from './installer-activity';
import { dispatchOrganizationsRoute } from './organizations/router';
import { dispatchDailyRoute } from './notify/daily';
import { dispatchDevicesRoute } from './notify/devices';
import { dispatchPracticeRoute } from './practice/practice';
import { dispatchCopyRoute } from './practice/copy';
import { dispatchMailRoute } from './notify/mail-reminders';
import { withQueryBudget } from './query-budget';
import { dispatchRegisterRoute } from './register/router';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      // Only active when D1_QUERY_LIMIT is set (the tests).
      const budgeted = withQueryBudget(env);
      const { pathname } = new URL(request.url);
      const response =
        (await dispatchOrganizationsRoute(request, budgeted, pathname)) ??
        (await dispatchBackupRoute(request, budgeted, pathname)) ??
        (await dispatchCopyRoute(request, budgeted, pathname)) ??
        (await dispatchMailRoute(request, budgeted, pathname)) ??
        (await dispatchPracticeRoute(request, budgeted, pathname)) ??
        (await dispatchDevicesRoute(request, budgeted, pathname)) ??
        (await dispatchRegisterRoute(request, budgeted, pathname)) ??
        (await dispatchInstallerActivityRoute(request, budgeted, pathname)) ??
        (await dispatchDailyRoute(request, budgeted, pathname)) ??
        (await dispatchDemoRoute(request, budgeted, pathname));
      return response ?? json({ error: 'Not found' }, 404);
    } catch (err) {
      // What went wrong goes to the log, not to the browser.
      console.error('Unexpected error', request.method, new URL(request.url).pathname, err);
      return json({ error: 'Unexpected error' }, 500);
    }
  },
};
