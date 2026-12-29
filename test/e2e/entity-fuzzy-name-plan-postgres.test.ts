import { registerPostgresTests } from '../helpers/test-backends.ts';

await registerPostgresTests(() => import('../entity-fuzzy-name-plan.test.ts'));
