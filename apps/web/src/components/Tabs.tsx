import { useId, useRef, type KeyboardEvent, type ReactNode } from "react";

export type Tab<T extends string> = Readonly<{ id: T; label: string; count?: number; panel: ReactNode }>;

/** A few views that share one place. Arrow keys walk the tabs, and only the open view is on the page. */
export function Tabs<T extends string>(props: {
  label: string;
  tabs: readonly Tab<T>[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
}) {
  const { label, tabs, value, onChange, className = "" } = props;
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  const at = tabs.findIndex((tab) => tab.id === value);
  const open = tabs[at]!;
  const onKeyDown = (event: KeyboardEvent): void => {
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    const next = (to + tabs.length) % tabs.length;
    onChange(tabs[next]!.id);
    list.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  return (
    <div className={`tabs ${className}`}>
      <div ref={list} className="tab-list" role="tablist" aria-label={label} onKeyDown={onKeyDown}>
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`${id}-${tab.id}`}
            aria-selected={tab.id === value}
            aria-controls={tab.id === value ? `${id}-panel` : undefined}
            tabIndex={tab.id === value ? 0 : -1}
            onClick={() => onChange(tab.id)}
          >
            {tab.label}
            {tab.count === undefined ? null : <span className="count num">{tab.count}</span>}
          </button>
        ))}
      </div>
      <div key={open.id} className="tab-panel" role="tabpanel" id={`${id}-panel`} aria-label={open.label} tabIndex={0}>
        {open.panel}
      </div>
    </div>
  );
}
