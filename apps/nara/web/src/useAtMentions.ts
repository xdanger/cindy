import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { api } from './api';
import {
  NO_AT_TRIGGER,
  atResourceText,
  atResourcesFromFiles,
  filterAtResources,
  type AtTriggerState,
} from './atMentionEditor';
import type { MarkdownComposerHandle } from './components/MarkdownComposer';
import { normalizeAgentKindToHarness } from './modelPickerPure';
import type { AtResource } from './sessionControl';
import { readFileIndex } from './workspace/files';

const SCAN_DEBOUNCE_MS = 120;
const VISIBLE_LIMIT = 40;
const NO_ITEMS: readonly AtResource[] = [];

export interface UseAtMentionsResult {
  open: boolean;
  noMatch: boolean;
  items: readonly AtResource[];
  focusedIndex: number;
  listboxId: string;
  activeOptionId: string | undefined;
  setFocusedIndex: (index: number) => void;
  onTriggerChange: (next: AtTriggerState) => void;
  onSelect: (item: AtResource) => void;
  onClose: () => void;
  onKeyDownIntercept: (event: KeyboardEvent) => boolean;
}

export function atMentionOptionId(listboxId: string, index: number): string {
  return `${listboxId}-at-${index}`;
}

export function useAtMentions({
  enabled,
  executorId,
  agentKind,
  workingDir,
  composerRef,
}: {
  enabled: boolean;
  executorId: string;
  agentKind: string | null | undefined;
  workingDir: string | null | undefined;
  composerRef: RefObject<MarkdownComposerHandle | null>;
}): UseAtMentionsResult {
  const harness = normalizeAgentKindToHarness(agentKind);
  const root = workingDir?.trim() ?? '';
  const scope = enabled && executorId && harness && root ? `${executorId}\u0000${harness}\u0000${root}` : '';
  const [trigger, setTrigger] = useState<AtTriggerState>(NO_AT_TRIGGER);
  const [closedAt, setClosedAt] = useState<number | null>(null);
  const [scan, setScan] = useState<{
    scope: string;
    items: readonly AtResource[];
    query: string;
  }>({
    scope: '',
    items: NO_ITEMS,
    query: '',
  });
  const [refusedScope, setRefusedScope] = useState('');
  const [focus, setFocus] = useState<{ query: string; index: number }>({ query: '', index: 0 });
  const listboxId = useId();
  const requestRef = useRef(0);
  const fileScanRef = useRef<{ scope: string; items: Promise<AtResource[] | null> } | null>(null);

  const query = trigger.kind === 'at' ? trigger.query : null;
  const from = trigger.kind === 'at' ? trigger.from : null;
  const wanted = Boolean(scope) && query !== null && closedAt !== from && refusedScope !== scope;

  useEffect(() => {
    if (closedAt !== null && closedAt !== from) setClosedAt(null);
    if (from === null) {
      setRefusedScope('');
      fileScanRef.current = null;
    }
  }, [closedAt, from]);

  useEffect(() => {
    if (!wanted || query === null || !harness) return;
    const request = ++requestRef.current;
    const timer = window.setTimeout(
      () => {
        const fromFiles = () => {
          if (fileScanRef.current?.scope !== scope) {
            fileScanRef.current = {
              scope,
              items: readFileIndex(executorId, root).then(
                (index) => atResourcesFromFiles(index.files),
                () => null,
              ),
            };
          }
          return fileScanRef.current.items;
        };
        void (
          fileScanRef.current?.scope === scope
            ? fromFiles()
            : api
                .scanAtResources(executorId, harness, root, query)
                .then((found) => found ?? fromFiles())
        ).then((found) => {
          if (requestRef.current !== request) return;
          if (found === null) setRefusedScope(scope);
          else setScan({ scope, items: found, query });
        });
      },
      query ? SCAN_DEBOUNCE_MS : 0,
    );
    return () => {
      window.clearTimeout(timer);
      requestRef.current += 1;
    };
  }, [executorId, harness, query, root, scope, wanted]);

  const items = useMemo(
    () =>
      wanted && query !== null && scan.scope === scope
        ? filterAtResources(scan.items, query, VISIBLE_LIMIT)
        : NO_ITEMS,
    [query, scan, scope, wanted],
  );
  const open = items.length > 0;
  const noMatch =
    wanted &&
    !open &&
    Boolean(query) &&
    scan.scope === scope &&
    query!.startsWith(scan.query) &&
    filterAtResources(scan.items, scan.query, 1).length === 0;
  const focusedIndex = focus.query === query ? Math.min(focus.index, items.length - 1) : 0;

  const setFocusedIndex = useCallback(
    (index: number) => setFocus({ query: query ?? '', index }),
    [query],
  );
  const onClose = useCallback(() => setClosedAt(from), [from]);
  const onSelect = useCallback(
    (item: AtResource) => {
      if (trigger.kind !== 'at') return;
      composerRef.current?.replaceRun(trigger, atResourceText(item));
    },
    [composerRef, trigger],
  );

  const onKeyDownIntercept = useCallback(
    (event: KeyboardEvent): boolean => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
      if (!open && !(noMatch && event.key === 'Escape')) return false;
      const consume = () => {
        event.preventDefault();
        event.stopPropagation();
        return true;
      };
      switch (event.key) {
        case 'ArrowDown':
          setFocusedIndex((focusedIndex + 1) % items.length);
          return consume();
        case 'ArrowUp':
          setFocusedIndex((focusedIndex - 1 + items.length) % items.length);
          return consume();
        case 'Enter':
        case 'Tab':
          onSelect(items[focusedIndex]!);
          return consume();
        case 'Escape':
          onClose();
          return consume();
        default:
          return false;
      }
    },
    [focusedIndex, items, noMatch, onClose, onSelect, open, setFocusedIndex],
  );

  return {
    open,
    noMatch,
    items,
    focusedIndex,
    listboxId,
    activeOptionId: open ? atMentionOptionId(listboxId, focusedIndex) : undefined,
    setFocusedIndex,
    onTriggerChange: setTrigger,
    onSelect,
    onClose,
    onKeyDownIntercept,
  };
}
