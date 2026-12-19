'use client';

import * as React from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';

const TYPING_PAUSE_MS = 300;

/**
 * A search box that filters the list while the owner types, by putting its
 * value in the URL under `name`. It sits in a GET form, so Enter and a browser
 * without scripts still work. `replace` keeps focus in the box and keeps Back
 * from stepping through every keystroke.
 */
export function SearchAsYouType({
  name,
  defaultValue,
  placeholder,
  className,
}: {
  name: string;
  defaultValue: string;
  placeholder: string;
  className: string;
}): React.JSX.Element {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const pause = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  React.useEffect(() => () => clearTimeout(pause.current), []);

  const onChange = (e: React.ChangeEvent<HTMLInputElement>): void => {
    const value = e.target.value.trim();
    clearTimeout(pause.current);
    pause.current = setTimeout(() => {
      const next = new URLSearchParams(params.toString());
      if (value) next.set(name, value);
      else next.delete(name);
      next.delete('offset');
      router.replace(`${pathname}?${next.toString()}`, { scroll: false });
    }, TYPING_PAUSE_MS);
  };

  return (
    <input type="search" name={name} defaultValue={defaultValue} placeholder={placeholder} onChange={onChange} className={className} />
  );
}
