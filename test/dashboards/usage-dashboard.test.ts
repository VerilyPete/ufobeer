/**
 * The committed Grafana dashboard (dashboards/usage.json) against the
 * GET /reports/usage contract: every query names a real view, reads only
 * fields that view returns, uses Infinity's backend parser (Grafana alerting
 * needs it), and carries no credential. Credentials live in the data source's
 * secure headers, never in the dashboard.
 */

import { describe, it, expect } from 'vitest';
import dashboard from '../../dashboards/usage.json';
import alerts from '../../dashboards/usage-alerts.json';
import { USAGE_REPORT_FIELDS } from '../../src/db/usage-report';
import { USAGE_REPORT_VIEWS, type UsageReportView } from '../../src/handlers/reports';

type Column = { selector: string; type: string };
type Param = { key: string; value: string };
type InfinityTarget = {
  datasource: { type: string; uid: string };
  type: string;
  source: string;
  parser: string;
  url: string;
  url_options: { method: string; params: Param[] };
  columns: Column[];
  root_selector: string;
  filterExpression?: string;
};
/** A panel reading another panel's query result through Grafana's built-in "Dashboard" data source. */
type SharedQueryTarget = { datasource: { type: string; uid: string }; panelId: number; withTransforms?: boolean };
type Target = InfinityTarget | SharedQueryTarget;
type Panel = { id: number; title: string; targets?: Target[]; transformations?: { id: string; options: unknown }[] };

const panels: readonly Panel[] = dashboard.panels;
const allTargets = panels.flatMap((panel) => (panel.targets ?? []).map((target) => ({ panel: panel.title, target })));
const isShared = (target: Target): target is SharedQueryTarget => 'panelId' in target;
const targets = allTargets.flatMap(({ panel, target }) => (isShared(target) ? [] : [{ panel, target }]));
const sharedTargets = allTargets.flatMap(({ panel, target }) => (isShared(target) ? [{ panel, target }] : []));

const isView = (value: string | undefined): value is UsageReportView =>
  USAGE_REPORT_VIEWS.some((view) => view === value);

const paramOf = (target: InfinityTarget, key: string): string | undefined =>
  target.url_options.params.find((param) => param.key === key)?.value;

describe('dashboards/usage.json', () => {
  it('asks for the Infinity data source on import instead of naming one', () => {
    expect(dashboard.__inputs).toEqual([expect.objectContaining({
      name: 'DS_UFOBEER', type: 'datasource', pluginId: 'yesoreyeram-infinity-datasource',
    })]);
  });

  it('has the panels the plan lists', () => {
    expect(panels.map((panel) => panel.title)).toEqual([
      'Active installs and sessions',
      'Events per day',
      'Feature adoption',
      'Repeat reporting by weekly cohort',
      'Ratios',
      'Ratios by app version',
      'App versions',
      'Apple Intelligence status',
      'Reports received and dropped',
      'Event entries dropped',
    ]);
  });

  it.each(targets)('$panel queries a real view through the backend parser', ({ target }) => {
    expect(target.datasource).toEqual({ type: 'yesoreyeram-infinity-datasource', uid: '${DS_UFOBEER}' });
    expect(target).toMatchObject({ type: 'json', source: 'url', parser: 'backend', url: '' });
    expect(target.url_options.method).toBe('GET');
    expect(isView(paramOf(target, 'view'))).toBe(true);
    expect(paramOf(target, 'from')).toBe('${__from}');
    expect(paramOf(target, 'to')).toBe('${__to}');
  });

  it.each(targets)('$panel reads only fields its view returns', ({ target }) => {
    const view = paramOf(target, 'view');
    const fields: readonly string[] = isView(view) ? USAGE_REPORT_FIELDS[view] : [];

    expect(target.columns.length).toBeGreaterThan(0);
    expect(target.columns.map((column) => column.selector).filter((selector) => !fields.includes(selector))).toEqual([]);
  });

  it.each(targets.filter(({ target }) => paramOf(target, 'view') === 'breakdown'))(
    '$panel filters on one breakdown dimension, through a column it selects',
    ({ target }) => {
      expect(target.columns.map((column) => column.selector)).toContain('dimension');
      expect(target.filterExpression).toMatch(/^dimension == '(app_version|ai_status|os_major)'$/);
    },
  );

  it.each(targets)('$panel reads every row of its view without a rows selector', ({ target }) => {
    expect(target.root_selector).toBe('');
  });

  it.each(targets.filter(({ target }) => paramOf(target, 'view') !== 'breakdown'))(
    '$panel does not filter its view',
    ({ target }) => {
      expect(target.filterExpression).toBeUndefined();
    },
  );

  describe('ratios panels', () => {
    const panelTitled = (title: string) => panels.find((panel) => panel.title === title);
    const scopeFilter = (matcher: 'equal' | 'notEqual') => [{
      id: 'filterByValue',
      options: { type: 'include', match: 'any', filters: [{ fieldName: 'Scope', config: { id: matcher, options: { value: 'all' } } }] },
    }];

    it('asks for view=ratios once, unfiltered, selecting scope under the name the filters use', () => {
      const ratiosTargets = targets.filter(({ target }) => paramOf(target, 'view') === 'ratios');

      expect(ratiosTargets.map(({ panel }) => panel)).toEqual(['Ratios']);
      expect(ratiosTargets[0]?.target.columns).toContainEqual({ selector: 'scope', text: 'Scope', type: 'string' });
    });

    it('feeds the version panel from the Ratios panel\'s query, before that panel\'s transformations', () => {
      expect(sharedTargets).toEqual([{
        panel: 'Ratios by app version',
        target: expect.objectContaining({
          datasource: { type: 'datasource', uid: '-- Dashboard --' },
          panelId: panelTitled('Ratios')?.id,
        }),
      }]);
      expect(sharedTargets[0]?.target.withTransforms ?? false).toBe(false);
    });

    it('keeps the overall rows in Ratios and the version rows in Ratios by app version', () => {
      expect(panelTitled('Ratios')?.transformations?.slice(0, 1)).toEqual(scopeFilter('equal'));
      expect(panelTitled('Ratios by app version')?.transformations?.slice(0, 1)).toEqual(scopeFilter('notEqual'));
    });
  });

  describe('column order', () => {
    // The backend parser returns columns in alphabetical order, so each table sets its own.
    const orderOf = (title: string) => panels.find((panel) => panel.title === title)?.transformations?.at(-1);
    const inOrder = (names: readonly string[]) => ({
      id: 'organize',
      options: { indexByName: Object.fromEntries(names.map((name, index) => [name, index])) },
    });

    it('puts the cohort first and the share last in the retention table', () => {
      expect(orderOf('Repeat reporting by weekly cohort')).toEqual(inOrder([
        'Cohort week', 'Weeks since first report', 'Cohort installs', 'Eligible installs', 'Reported in the week', 'Share of eligible',
      ]));
    });

    it('puts the ratio and its value first in both ratios tables', () => {
      const order = inOrder(['Ratio', 'Scope', 'Ratio value', 'Numerator', 'Denominator', 'Installs', 'Installs with numerator']);

      expect(orderOf('Ratios')).toEqual(order);
      expect(orderOf('Ratios by app version')).toEqual(order);
    });

    it('does not call the ratio\'s value "Value", which Grafana shows as the query letter in a panel reading another panel\'s query', () => {
      const ratiosTarget = targets.find(({ target }) => paramOf(target, 'view') === 'ratios')?.target;

      expect(ratiosTarget?.columns).toContainEqual({ selector: 'value', text: 'Ratio value', type: 'number' });
    });
  });

  it('gives every panel its own ID', () => {
    expect(new Set(panels.map((panel) => panel.id)).size).toBe(panels.length);
  });

  it('carries no credential or header', () => {
    const text = JSON.stringify(dashboard);

    expect(text).not.toMatch(/authorization|x-api-key|bearer|secure/i);
  });
});

type AlertModel = {
  type: string;
  source?: string;
  parser?: string;
  url?: string;
  root_selector?: string;
  url_options?: { method: string; params: Param[] };
  columns?: Column[];
  reducer?: string;
  expression?: string;
  conditions?: { evaluator: { type: string; params: number[] } }[];
};
type AlertQuery = { refId: string; datasourceUid: string; relativeTimeRange?: { from: number; to: number }; model: AlertModel };
type AlertRule = { uid: string; title: string; condition: string; for: string; noDataState: string; execErrState: string; data: AlertQuery[]; notification_settings: { receiver: string } };

describe('dashboards/usage-alerts.json', () => {
  const rules: readonly AlertRule[] = alerts.rules;
  const queryOf = (rule: AlertRule) => rule.data.find((step) => step.datasourceUid !== '__expr__');
  const numberColumns = (rule: AlertRule) =>
    (queryOf(rule)?.model.columns ?? []).filter((column) => column.type === 'number').map((column) => column.selector);

  it('has the no-reports rule and one rule per drop counter, evaluated hourly', () => {
    expect(alerts.interval).toBe(3600);
    expect(rules.map((rule) => numberColumns(rule))).toEqual([
      ['posts'], ['dropped_post_cap'], ['dropped_new_install'], ['dropped_all_events'], ['dropped_events'],
    ]);
  });

  it('needs two consecutive days without a report, but only the last day for a drop', () => {
    const reducers = rules.map((rule) => rule.data.find((step) => step.model.type === 'reduce')?.model.reducer);

    expect(reducers).toEqual(['max', 'last', 'last', 'last', 'last']);
  });

  it('fires below one post for no reports, and above zero for a drop, on the reduced value', () => {
    const thresholds = rules.map((rule) => {
      const reduce = rule.data.find((step) => step.model.type === 'reduce');
      const threshold = rule.data.find((step) => step.refId === rule.condition);
      return {
        serverSide: reduce?.datasourceUid === '__expr__' && threshold?.datasourceUid === '__expr__',
        reduces: reduce?.model.expression === queryOf(rule)?.refId,
        tests: threshold?.model.expression === reduce?.refId,
        type: threshold?.model.type,
        conditions: threshold?.model.conditions,
      };
    });

    const firesWhen = (type: string, cutoff: number) => ({
      serverSide: true, reduces: true, tests: true, type: 'threshold', conditions: [{ evaluator: { type, params: [cutoff] } }],
    });
    expect(thresholds).toEqual([
      firesWhen('lt', 1), firesWhen('gt', 0), firesWhen('gt', 0), firesWhen('gt', 0), firesWhen('gt', 0),
    ]);
  });

  it.each(rules)('$title asks for the last two complete UTC days through the backend parser', (rule) => {
    const query = queryOf(rule);

    expect(query?.datasourceUid).toBe('${DS_UFOBEER}');
    expect(query?.relativeTimeRange).toEqual({ from: 172800, to: 86400 });
    expect(query?.model).toMatchObject({ type: 'json', source: 'url', parser: 'backend', url: '', root_selector: '' });
    expect(query?.model.url_options?.params).toEqual([
      { key: 'view', value: 'daily' }, { key: 'from', value: '${__from}' }, { key: 'to', value: '${__to}' },
    ]);
  });

  it.each(rules)('$title reads one number the daily view returns, so each rule yields one series', (rule) => {
    const columns = numberColumns(rule);

    expect(columns).toHaveLength(1);
    expect(USAGE_REPORT_FIELDS.daily).toEqual(expect.arrayContaining(columns));
  });

  it.each(rules)('$title alerts on query errors with no pending period and notifies the usage contact point', (rule) => {
    expect(rule.execErrState).toBe('Alerting');
    expect(rule.for).toBe('0s');
    expect(rule.notification_settings.receiver).toBe('BeerSelector usage email');
  });

  it('treats missing data as an alert for reports, but as no drops before the counters existed', () => {
    expect(rules.map((rule) => rule.noDataState)).toEqual(['Alerting', 'OK', 'OK', 'OK', 'OK']);
  });

  it('carries no credential', () => {
    expect(JSON.stringify(alerts)).not.toMatch(/authorization|x-api-key|bearer|secure/i);
  });
});
