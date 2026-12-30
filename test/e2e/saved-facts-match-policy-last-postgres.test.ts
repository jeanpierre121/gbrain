import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../saved-facts-match-policy-last.test.ts'));
