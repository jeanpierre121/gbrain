import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../sweep-new-work-only.test.ts'));
