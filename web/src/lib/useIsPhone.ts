import { useEffect, useState } from 'react';

/** Phone layout breakpoint — matches the `max-width: 700px` mobile CSS used across the app. */
export const PHONE_QUERY = '(max-width: 700px)';

export function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(PHONE_QUERY).matches);
  useEffect(() => {
    const mq = window.matchMedia(PHONE_QUERY);
    const on = () => setPhone(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return phone;
}

/** Lets the chat header's ☰ open the phone conversation drawer owned by the app shell. */
export const MOBILE_NAV_EVENT = 'assistant-toggle-mobile-nav';
export const toggleMobileNav = () => window.dispatchEvent(new Event(MOBILE_NAV_EVENT));
