import * as client from '@prometheus-io/client';
import { Registry } from '@prometheus-io/client';
import { getPrometheusMetrics, init } from 'mongodash';
import { expectType } from './expectType.js';

export async function initWithClient(): Promise<void> {
    await init({ uri: 'mongodb://127.0.0.1/app', monitoring: { enabled: true, client } });
}

export async function appAndTaskMetrics(appRegistry: Registry): Promise<string> {
    const taskRegistry = await getPrometheusMetrics<Registry>();
    expectType<Registry | null, typeof taskRegistry>();
    return Registry.merge(taskRegistry ? [appRegistry, taskRegistry] : [appRegistry]).metrics();
}
