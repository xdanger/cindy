import { prStatusKey } from '@cindy/maker-shared';
import { mostUrgentPrEntry, resolvePrSignal, splitSettledPrEntries } from './prSignal';
import type { ThreadPrEntry } from './prStatus';

export const PR_LEAD_SHOWN_ABOVE = 3;

export interface PrCardLayout {
  order: readonly string[];
  folded: ReadonlySet<string>;
  showsLead: boolean;
}

export function layOutPrCards(entries: readonly ThreadPrEntry[]): PrCardLayout {
  const lead = mostUrgentPrEntry(entries);
  const tone = lead ? resolvePrSignal(lead.status).tone : 'neutral';
  return {
    order: entries.map((entry) => prStatusKey(entry.ref)),
    folded: new Set(splitSettledPrEntries(entries).folded.map((entry) => prStatusKey(entry.ref))),
    showsLead:
      entries.length > PR_LEAD_SHOWN_ABOVE &&
      lead !== entries[0] &&
      tone !== 'neutral' &&
      tone !== 'done',
  };
}

export function keepPrCardLayout(
  held: PrCardLayout,
  entries: readonly ThreadPrEntry[],
): PrCardLayout {
  const present = new Set(entries.map((entry) => prStatusKey(entry.ref)));
  const known = new Set(held.order);
  return {
    order: [
      ...held.order.filter((key) => present.has(key)),
      ...[...present].filter((key) => !known.has(key)),
    ],
    folded: new Set([...held.folded].filter((key) => present.has(key))),
    showsLead: held.showsLead && entries.length > 1,
  };
}

export function arrangePrEntries(
  entries: readonly ThreadPrEntry[],
  layout: PrCardLayout,
): ThreadPrEntry[] {
  const byKey = new Map(entries.map((entry) => [prStatusKey(entry.ref), entry] as const));
  return layout.order.flatMap((key) => byKey.get(key) ?? []);
}
