import React, { useState } from 'react';

interface LearnMoreProps {
  children: React.ReactNode;
  label?: string;
}

/** Keeps a setting's help text to one short line while tucking details behind a toggle. */
export const LearnMore: React.FC<LearnMoreProps> = ({ children, label = 'Learn more' }) => {
  const [open, setOpen] = useState(false);
  return (
    <span className="learn-more">
      <button
        type="button"
        className="learn-more-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? 'Hide details' : label}
      </button>
      {open && <span className="learn-more-body">{children}</span>}
    </span>
  );
};
