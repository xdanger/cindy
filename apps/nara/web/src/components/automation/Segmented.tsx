import { useId, type ReactNode } from 'react';

export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly { value: T; label: string; icon?: ReactNode }[];
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <div className="nara-seg" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <label key={option.value} className={`nara-seg-item${option.value === value ? ' is-on' : ''}`}>
          <input
            type="radio"
            className="nara-sr-only"
            name={name}
            checked={option.value === value}
            onChange={() => onChange(option.value)}
          />
          {option.icon}
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
}
