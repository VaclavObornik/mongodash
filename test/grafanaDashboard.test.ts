import { readFileSync } from 'fs';
import { join } from 'path';
import { MetricsCollector } from '../src/reactiveTasks/MetricsCollector';

const dashboard = JSON.parse(readFileSync(join(__dirname, '../grafana/reactive_tasks.json'), 'utf8'));
const panels: any[] = dashboard.panels;
const targets: any[] = panels.flatMap((panel) => panel.targets ?? []);
const queries: string[] = targets.map(({ expr }) => expr);

async function getExportedNames(): Promise<string[]> {
    const noRecords = { getAllEntries: () => [] } as any;
    const noDocument = { findOne: async () => null } as any;
    const collector = new MetricsCollector('leader', noRecords, noDocument, { isLeader: true } as any, { enabled: true, scrapeMode: 'local' });
    const text = await (await collector.getPrometheusMetrics())!.metrics();
    return text.match(/(?<=# TYPE )\w+/g)!;
}

describe('Grafana dashboard', () => {
    it('looks back 5 minutes, because scrapes and saves of the metrics are one minute apart by default', () => {
        const windows = queries.flatMap((query) => query.match(/\[[^\]]*\]/g) ?? []);

        expect(new Set(windows)).toEqual(new Set(['[5m]']));
    });

    it('queries only metrics that are exported', async () => {
        const names = queries.flatMap((query) => query.match(/reactive_tasks_\w+/g) ?? []).map((name) => name.replace(/_(count|bucket|sum)$/, ''));

        expect(names.length).toBeGreaterThanOrEqual(queries.length);
        expect(await getExportedNames()).toEqual(expect.arrayContaining(names));
    });

    it('lets the user choose the data source of all panels', () => {
        const panelsWithQueries = panels.filter((panel) => panel.targets);
        const sources = [...panelsWithQueries, ...targets].map(({ datasource }) => datasource);

        expect(dashboard.templating.list).toContainEqual(expect.objectContaining({ name: 'datasource', type: 'datasource', query: 'prometheus' }));
        expect(new Set(sources.map((source) => source?.uid))).toEqual(new Set(['${datasource}']));
    });

    it('has an own id for every panel', () => {
        const ids = panels.map(({ id }) => id);

        expect(ids).not.toContain(undefined);
        expect(new Set(ids).size).toBe(ids.length);
    });
});
