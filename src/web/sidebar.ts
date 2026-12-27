const storageKey = 'agencia.sidebar-hidden';
const hiddenAttribute = 'data-sidebar-hidden';

export function restoreSidebar() {
  try {
    document.documentElement.toggleAttribute(hiddenAttribute, localStorage.getItem(storageKey) === 'true');
  } catch {
    // Storage can be unavailable. Start with the sidebar visible.
  }
}

export function makeSidebar(phone: Pick<MediaQueryList, 'matches'>) {
  const root = document.documentElement;
  const hide = document.querySelector<HTMLButtonElement>('#hide-sidebar')!;
  const show = document.querySelector<HTMLButtonElement>('#show-sidebar')!;
  const count = show.querySelector<HTMLElement>('.count')!;

  function setHidden(hidden: boolean) {
    root.toggleAttribute(hiddenAttribute, hidden);
    (hidden ? show : hide).focus();
    try {
      localStorage.setItem(storageKey, String(hidden));
    } catch {
      // The page can still hold the choice in memory.
    }
  }

  hide.addEventListener('click', () => setHidden(true));
  show.addEventListener('click', () => setHidden(false));

  return {
    setNeedsCount(needs: number) {
      const label = needs ? `Show sidebar, ${needs} ${needs === 1 ? 'needs' : 'need'} you` : 'Show sidebar';
      if (show.getAttribute('aria-label') !== label) show.setAttribute('aria-label', label);
      count.textContent = needs ? String(needs) : '';
      count.hidden = !needs;
    },
    focusShow() {
      if (phone.matches || !root.hasAttribute(hiddenAttribute)) return false;
      show.focus();
      return true;
    },
  };
}
