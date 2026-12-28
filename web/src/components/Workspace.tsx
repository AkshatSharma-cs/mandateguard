import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { X, type LucideIcon } from 'lucide-react';

export function Heading({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <div className="head">
      <div>
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {children}
    </div>
  );
}

export function Tabs({
  options,
  value,
  onChange,
}: {
  options: readonly string[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="pills">
      {options.map((option) => (
        <button type="button" key={option} aria-pressed={option === value} onClick={() => onChange(option)}>
          {option}
        </button>
      ))}
    </div>
  );
}

export function Status({ label, tone = '' }: { label: string; tone?: string }) {
  return (
    <span className={'state ' + tone}>
      <i aria-hidden="true" />
      {label}
    </span>
  );
}

export type Fact = [string, ReactNode, LucideIcon?];
export function Facts({ rows }: { rows: Fact[] }) {
  return (
    <div className="factsheet">
      {rows.map(([label, value, Icon]) => (
        <div key={label}>
          <span>
            {Icon && <Icon aria-hidden="true" />}
            {label}
          </span>
          <strong>{value}</strong>
        </div>
      ))}
    </div>
  );
}

export function Modal({
  title,
  close,
  busy,
  children,
}: {
  title: string;
  close: () => void;
  busy?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const trigger = document.activeElement;
    const dialog = ref.current!;
    dialog.showModal();
    return () => {
      dialog.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="stack">
        <div className="between">
          <h2>{title}</h2>
          <button type="button" disabled={busy} aria-label="Close" className="mbtn icon" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

export function Confirmation({
  title,
  children,
  close,
  accept,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  accept: () => void;
}) {
  return (
    <Modal title={title} close={close}>
      <p>{children}</p>
      <div className="bar">
        <button type="button" className="mbtn primary" onClick={accept}>
          {title}
        </button>
        <button type="button" className="mbtn" onClick={close}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}
