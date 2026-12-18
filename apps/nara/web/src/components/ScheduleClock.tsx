import { Clock } from 'lucide-react';

export function ScheduleClock({ paused }: { paused: boolean }) {
  return (
    <span className={`nara-thread-meta-icon${paused ? ' is-paused' : ' scheduled-active'}`} aria-hidden="true">
      <Clock size={11} strokeWidth={1.85} />
    </span>
  );
}
