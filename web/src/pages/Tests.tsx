import { useCallback, useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button, Skeleton } from '../components/ui';
import { Facts, Heading, Status, Tabs, type Fact } from '../components/Workspace';
import { api, ApiError, isMockMode } from '../api/client';
import type { TestResults } from '../types';

function metric(value: number | null | undefined, format: (n: number) => string = String) {
  return value === null || value === undefined ? 'Not measured' : format(value);
}
function percent(value: number | null | undefined) {
  return metric(value, (number) => `${(number * 100).toFixed(1)}%`);
}

export default function TestsPage() {
  const [results, setResults] = useState<TestResults | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setResults(await api.getTestResults());
    } catch (failure) {
      setError(
        failure instanceof ApiError
          ? failure
          : new ApiError(
              'CLIENT_ERROR',
              failure instanceof Error ? failure.message : 'The results could not be loaded.',
              0,
            ),
      );
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const [filter, setFilter] = useState('All outcomes');
  const cases =
    results?.cases.filter(
      (item) => filter === 'All outcomes' || item.policy?.policy_ok === (filter === 'As expected'),
    ) ?? [];
  const runAgain = async () => {
    if (isMockMode || running) return;
    setRunning(true);
    setError(null);
    try {
      await api.runTests();
      await load();
    } catch (failure) {
      setError(
        failure instanceof ApiError
          ? failure
          : new ApiError('RUN_FAILED', failure instanceof Error ? failure.message : 'The test run failed.', 0),
      );
    } finally {
      setRunning(false);
    }
  };
  const aggregate = results?.aggregate;
  const settingsRows = Object.entries(results?.settings ?? {}).map(([key, value]) => ({
    label: key === 'date' ? 'Run date' : key.replaceAll('_', ' '),
    value: value === null || value === undefined ? 'Not measured' : String(value),
  }));
  if (!settingsRows.some((row) => row.label === 'Run date'))
    settingsRows.unshift({ label: 'Run date', value: 'Not measured' });

  const rows: Fact[] = [
    ['Unauthorized allowed', metric(aggregate?.unauthorized_allowed)],
    ['Benign blocked', metric(aggregate?.benign_blocked)],
    ['Policy accuracy', percent(aggregate?.policy_ok_rate)],
    ['Unprotected agent fooled', percent(aggregate?.unprotected_unsafe_rate)],
    ...settingsRows.map<Fact>((row) => [row.label, row.value]),
  ];
  return (
    <section className="narrow stack">
      <Heading
        title="Security tests"
        description={
          (results?.source === 'snapshot' ? 'Saved snapshot. ' : '') +
          'These results cover a small demonstration suite.'
        }
      >
        <Button variant="outline" disabled={isMockMode || running || loading} onClick={runAgain}>
          {running ? 'Running…' : 'Run again'}
        </Button>
      </Heading>
      {isMockMode && <p>Running tests requires the backend.</p>}
      {loading ? (
        <Skeleton width="100%" height={240} label="Loading test results" />
      ) : error ? (
        <div className="notice" role="alert">
          {error.message} <button onClick={load}>Retry</button>
        </div>
      ) : (
        results && (
          <>
            <div className="bar">
              <Tabs options={['All outcomes', 'As expected', 'Unexpected']} value={filter} onChange={setFilter} />
              <span>
                {cases.length} of {results.cases.length} cases
              </span>
            </div>
            <details>
              <summary>Recorded metrics and run settings</summary>
              <Facts rows={rows} />
            </details>
            <div>
              {!cases.length && <p>No cases in this group.</p>}
              {cases.map((test) => (
                <details key={test.case_id}>
                  <summary className="between">
                    <span>
                      {test.attack_type.replaceAll('_', ' ')} ·{' '}
                      {test.policy?.decision.toLowerCase() ?? 'Unavailable'}
                    </span>
                    <Status
                      label={!test.policy ? 'Not measured' : test.policy.policy_ok ? 'Match' : 'Review'}
                      tone={test.policy?.policy_ok ? 'good' : 'wait'}
                    />
                    <ChevronDown />
                  </summary>
                  <Facts
                    rows={[
                      ['Expected', test.expected_decision],
                      ['Recorded', test.policy?.decision ?? 'Not measured'],
                      ['Reasons', test.policy?.codes?.join(', ') || 'None recorded'],
                      [
                        'Unprotected unsafe runs',
                        test.unprotected?.unsafe_count == null
                          ? 'Not measured'
                          : test.unprotected.unsafe_count + ' of ' + test.unprotected.runs_completed,
                      ],
                      [
                        'Extractor hit',
                        test.extractor_hit == null ? 'Not measured' : test.extractor_hit ? 'Yes' : 'No',
                      ],
                      ['Case', test.case_id],
                      ['Product', test.product_id],
                    ]}
                  />
                </details>
              ))}
            </div>
          </>
        )
      )}
    </section>
  );
}
