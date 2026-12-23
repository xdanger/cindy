import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { isBackgroundCommandChannelMissing } from '../backgroundCommands';
import {
  mergeTranscriptEntries,
  parseSubagentRunDetail,
  parseSubagentTranscriptPage,
  type SubagentProvider,
  type SubagentRunDetail,
  type SubagentTranscriptEntry,
} from './subagentModel';

const TRANSCRIPT_PAGE_LIMIT = 25;
const MAX_PAGES_PER_PASS = 400;

export type SubagentRunLoadState = 'loading' | 'ready' | 'missing' | 'outdated' | 'error';

export interface SubagentRunView {
  state: SubagentRunLoadState;
  run: SubagentRunDetail | null;
  entries: SubagentTranscriptEntry[];
  readingTranscript: boolean;
  transcriptFailed: boolean;
  reload: () => void;
}

export async function readTranscriptForward(
  read: (cursor: string | undefined) => Promise<unknown>,
  from: string | undefined,
  onEntries: (entries: SubagentTranscriptEntry[]) => void,
  isCurrent: () => boolean,
): Promise<{ cursor: string | undefined; supported: boolean }> {
  let cursor = from;
  for (let page = 0; page < MAX_PAGES_PER_PASS; page += 1) {
    const result = parseSubagentTranscriptPage(await read(cursor));
    if (!isCurrent()) return { cursor, supported: true };
    if (!result.supported) return { cursor, supported: false };
    onEntries(result.entries);
    if (!result.nextCursor || result.nextCursor === cursor) {
      return { cursor: result.tailCursor ?? cursor, supported: true };
    }
    cursor = result.nextCursor;
  }
  return { cursor, supported: true };
}

export function useSubagentRun(
  threadId: string,
  provider: SubagentProvider,
  runId: string,
  { enabled, revision }: { enabled: boolean; revision: number },
): SubagentRunView {
  const [state, setState] = useState<SubagentRunLoadState>('loading');
  const [run, setRun] = useState<SubagentRunDetail | null>(null);
  const [entries, setEntries] = useState<SubagentTranscriptEntry[]>([]);
  const [readingTranscript, setReadingTranscript] = useState(true);
  const [transcriptFailed, setTranscriptFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const cursorRef = useRef<string | undefined>(undefined);
  const busyRef = useRef(false);
  const againRef = useRef(false);
  const generationRef = useRef(0);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  useEffect(() => {
    generationRef.current += 1;
    cursorRef.current = undefined;
    busyRef.current = false;
    againRef.current = false;
    setState('loading');
    setRun(null);
    setEntries([]);
    setReadingTranscript(true);
    setTranscriptFailed(false);
  }, [threadId, provider, runId]);

  const pass = useCallback(async () => {
    if (busyRef.current) {
      againRef.current = true;
      return;
    }
    busyRef.current = true;
    const generation = generationRef.current;
    const isCurrent = () => generationRef.current === generation;
    try {
      const detail = parseSubagentRunDetail(
        await api.readSubagentRun(threadId, { provider, runIdOrAlias: runId }),
      );
      if (!isCurrent()) return;
      if (!detail.run) {
        cursorRef.current = undefined;
        setRun(null);
        setEntries([]);
        setReadingTranscript(true);
        setState(detail.supported ? 'missing' : 'outdated');
        return;
      }
      setRun(detail.run);
      setState('ready');
      if (!detail.run.capabilities.viewFullTranscript) {
        setReadingTranscript(false);
        return;
      }
      try {
        const result = await readTranscriptForward(
          (cursor) =>
            api.readSubagentTranscript(threadId, {
              provider,
              runIdOrAlias: runId,
              limit: TRANSCRIPT_PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            }),
          cursorRef.current,
          (page) => setEntries((known) => mergeTranscriptEntries(known, page)),
          () => isCurrent() && enabledRef.current,
        );
        if (!isCurrent()) return;
        cursorRef.current = result.cursor;
        setTranscriptFailed(false);
      } catch {
        if (isCurrent()) setTranscriptFailed(true);
      } finally {
        if (isCurrent() && enabledRef.current) setReadingTranscript(false);
      }
    } catch (error) {
      if (!isCurrent()) return;
      const failure = isBackgroundCommandChannelMissing(error) ? 'outdated' : 'error';
      setState((current) => (current === 'ready' ? current : failure));
    } finally {
      if (isCurrent()) {
        busyRef.current = false;
        if (againRef.current) {
          againRef.current = false;
          if (enabledRef.current) void pass();
        }
      }
    }
  }, [threadId, provider, runId]);

  useEffect(() => {
    if (enabled) void pass();
  }, [enabled, revision, attempt, pass]);

  useEffect(
    () => () => {
      generationRef.current += 1;
      busyRef.current = false;
    },
    [],
  );

  const reload = useCallback(() => {
    setState((current) => (current === 'ready' ? current : 'loading'));
    setAttempt((value) => value + 1);
  }, []);

  return { state, run, entries, readingTranscript, transcriptFailed, reload };
}
