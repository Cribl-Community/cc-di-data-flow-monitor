/**
 * Recent run history and per-run task logs for one Collector, for the detail drawer.
 *
 * Fetched on demand when a Collector's drawer opens rather than eagerly with the graph: run logs
 * are a per-run round trip and only matter once someone is actually looking at that one Collector.
 * Mirrors how the drawer already treats trends.
 *
 * A Collector is the one Source kind with nothing useful in the ordinary status endpoints — Cribl
 * excludes it from both the group-scoped and the per-worker `/system/status/inputs` — so before
 * this, its drawer could say nothing at all about *why* it was or wasn't collecting. Run history
 * plus task logs is the real answer to that question.
 */

import { useEffect, useState } from 'react';
import {
  fetchCollectorRunLogs,
  listCollectorRuns,
  summarizeRunsForCollector,
  type CollectorRunLogEntry,
  type CollectorRunSummary,
} from '../api/collectors';

export interface UseCollectorRunsResult {
  runs: CollectorRunSummary[];
  /** Which run's log is currently loaded/loading. */
  selectedRunId: string | undefined;
  logs: CollectorRunLogEntry[];
  status: 'idle' | 'loading' | 'ready' | 'error';
  logsStatus: 'idle' | 'loading' | 'ready' | 'error';
  selectRun: (runId: string) => void;
}

const NO_RUNS: CollectorRunSummary[] = [];
const NO_LOGS: CollectorRunLogEntry[] = [];

export function useCollectorRuns(groupId: string | undefined, collectorId: string | undefined): UseCollectorRunsResult {
  const [runs, setRuns] = useState<CollectorRunSummary[]>(NO_RUNS);
  const [status, setStatus] = useState<UseCollectorRunsResult['status']>('idle');
  const [selectedRunId, setSelectedRunId] = useState<string | undefined>(undefined);
  const [logs, setLogs] = useState<CollectorRunLogEntry[]>(NO_LOGS);
  const [logsStatus, setLogsStatus] = useState<UseCollectorRunsResult['logsStatus']>('idle');

  useEffect(() => {
    setRuns(NO_RUNS);
    setLogs(NO_LOGS);
    setSelectedRunId(undefined);
    setLogsStatus('idle');
    if (!groupId || !collectorId) {
      setStatus('idle');
      return;
    }
    let cancelled = false;
    setStatus('loading');
    listCollectorRuns(groupId)
      .then((all) => {
        if (cancelled) return;
        const mine = summarizeRunsForCollector(all, collectorId);
        setRuns(mine);
        setStatus('ready');
        // Default to the run a reader most likely came here about: the newest failure if there is
        // one, otherwise simply the newest.
        const firstFailed = mine.find((r) => r.tasksFailed > 0 || r.state === 'failed');
        setSelectedRunId((firstFailed ?? mine[0])?.runId);
      })
      .catch(() => {
        if (!cancelled) {
          setRuns(NO_RUNS);
          setStatus('error');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [groupId, collectorId]);

  useEffect(() => {
    setLogs(NO_LOGS);
    if (!groupId || !selectedRunId) {
      setLogsStatus('idle');
      return;
    }
    let cancelled = false;
    setLogsStatus('loading');
    fetchCollectorRunLogs(groupId, selectedRunId)
      .then((entries) => {
        if (cancelled) return;
        setLogs(entries);
        setLogsStatus('ready');
      })
      .catch(() => {
        if (!cancelled) {
          setLogs(NO_LOGS);
          setLogsStatus('error');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [groupId, selectedRunId]);

  return { runs, selectedRunId, logs, status, logsStatus, selectRun: setSelectedRunId };
}
