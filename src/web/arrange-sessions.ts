import type { MoveSession, SessionSection } from '../shared/messages.ts';

// Let a slightly unsteady click through and leave ordinary touch swipes to the browser.
const slop = 5;
// Start a deliberate hold before the phone's own long press.
const holdTime = 400;
// Start scrolling just inside the list edge.
const scrollEdge = 36;
// Move at most a fraction of a row per frame so the drop position stays visible.
const scrollStep = 12;
// Give displaced rows a brief slide without delaying the drop.
const slideTime = 120;

interface Press {
  row: HTMLLIElement;
  button: HTMLButtonElement;
  source: 'mouse' | 'touch';
  pointer: number;
  x: number;
  y: number;
  startY: number;
  unloaded: boolean;
  timer?: number;
  drag?: { offset: number; frame: number; from: MoveSession };
}

export function placeRow(group: HTMLElement, row: HTMLElement, before: Element | null) {
  if (row.parentElement === group && typeof group.moveBefore === 'function') {
    group.moveBefore(row, before);
    return;
  }
  const focus = document.activeElement;
  group.insertBefore(row, before);
  if (focus instanceof HTMLElement && row.contains(focus) && document.activeElement !== focus) {
    focus.focus({ preventScroll: true });
  }
}

// Compare the leading edge, not the middle. The dragged row stops at the ends of the list, where its
// middle only draws level with an equally tall row's, so it could never pass the first one.
export function rowBelow(row: Element, others: Iterable<Element>, top: number, bottom: number) {
  for (const item of others) {
    if (item === row) continue;
    const bounds = item.getBoundingClientRect();
    const above = item.compareDocumentPosition(row) & 4; // DOCUMENT_POSITION_FOLLOWING: the row comes after this one.
    if ((above ? top : bottom) < (bounds.top + bounds.bottom) / 2) return item;
  }
  return null;
}

function neighbours(row: HTMLElement, hold: HTMLElement): MoveSession {
  return {
    section: row.parentElement === hold ? 'hold' : 'sessions',
    previous: (row.previousElementSibling as HTMLElement | null)?.dataset.session ?? null,
    next: (row.nextElementSibling as HTMLElement | null)?.dataset.session ?? null,
  };
}

export function makeSessionArrangement(
  list: HTMLElement, sections: Record<SessionSection, HTMLElement>, divider: HTMLElement,
  status: HTMLElement, restore: () => void,
  refresh: () => void, error: (message: string) => void,
) {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let press: Press | undefined;
  let blockClick = false;
  let pending: { phase: 'saving' | 'refreshing'; announce?: HTMLLIElement } | undefined;

  function showHold(show: boolean) {
    sections.hold.hidden = divider.hidden = !show;
  }

  function restoreRows() {
    restore();
    showHold(Boolean(sections.hold.childElementCount));
  }

  function rowAt(target: EventTarget | null) {
    const row = target instanceof Element ? target.closest<HTMLLIElement>('li[data-session]') : null;
    return row?.parentElement === sections.sessions || row?.parentElement === sections.hold ? row : undefined;
  }

  async function save(row: HTMLLIElement, announce = false) {
    error('');
    status.textContent = '';
    pending = { phase: 'saving', announce: announce ? row : undefined };
    const fallback = 'Could not move the session.';
    try {
      const response = await fetch(`/sessions/${row.dataset.session}/move`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(neighbours(row, sections.hold)),
      });
      if (!response.ok) throw new Error(await response.text() || fallback);
      pending.phase = 'refreshing';
      // This subscription starts after the write. Its first list also arrives for a move
      // that changed the saved order without changing what the server displays.
      refresh();
    } catch (failure) {
      pending = undefined;
      restoreRows();
      error(failure instanceof Error && !(failure instanceof TypeError) ? failure.message : fallback);
    }
  }

  function position(current: Press, scroll: boolean) {
    const { row, button, y, drag } = current;
    if (!drag) return;
    if (scroll) {
      const view = list.getBoundingClientRect();
      const edge = Math.min(scrollEdge, view.height / 2);
      if (edge) {
        const down = Math.max(0, y - (view.bottom - edge));
        const up = Math.max(0, (view.top + edge) - y);
        const speed = Math.max(-1, Math.min(1, (down - up) / edge));
        const remaining = Math.max(0, sections.hold.getBoundingClientRect().bottom - view.bottom);
        list.scrollTop += Math.min(scrollStep * speed, remaining);
      }
    }
    const height = row.getBoundingClientRect().height;
    const top = Math.max(sections.sessions.getBoundingClientRect().top,
      Math.min(sections.hold.getBoundingClientRect().bottom - height, y - drag.offset));
    const center = top + height / 2;
    const line = divider.getBoundingClientRect();
    const destination = center < (line.top + line.bottom) / 2 ? sections.sessions : sections.hold;
    const before = rowBelow(row, destination.children, top, top + height);
    if (row.parentElement !== destination || row.nextElementSibling !== before) {
      const shifted = reducedMotion.matches ? [] : [...sections.sessions.children, ...sections.hold.children]
        .filter(item => item !== row).map(item => {
          const button = item.firstElementChild!;
          return { item, button, top: button.getBoundingClientRect().top };
        });
      placeRow(destination, row, before);
      for (const { item, button, top } of shifted) {
        const distance = top - item.getBoundingClientRect().top;
        if (!distance) continue;
        button.getAnimations().forEach(animation => animation.cancel());
        button.animate([{ transform: `translateY(${distance}px)` },
          { transform: 'translateY(0)' }], { duration: slideTime, easing: 'ease-out' });
      }
    }
    button.style.transform = `translateY(${top - row.getBoundingClientRect().top}px)`;
  }

  function start(current: Press) {
    blockClick = true;
    if (current.source === 'mouse') list.setPointerCapture(current.pointer);
    const bounds = current.row.getBoundingClientRect();
    const drag = { offset: current.startY - bounds.top, frame: 0, from: neighbours(current.row, sections.hold) };
    current.drag = drag;
    current.row.classList.add('moving-row');
    list.style.setProperty('--moving-row-height', `${bounds.height}px`);
    list.classList.add('dragging');
    showHold(true);
    const draw = () => {
      if (press !== current) return;
      if (!current.row.offsetHeight) {
        finish();
        return;
      }
      position(current, true);
      drag.frame = requestAnimationFrame(draw);
    };
    drag.frame = requestAnimationFrame(draw);
  }

  function finish(drop = false) {
    const current = press;
    if (!current) return;
    press = undefined;
    clearTimeout(current.timer);
    const { drag, row, button } = current;
    if (!drag) return;
    cancelAnimationFrame(drag.frame);
    if (current.source === 'mouse' && list.hasPointerCapture(current.pointer)) {
      list.releasePointerCapture(current.pointer);
    }
    row.classList.remove('moving-row');
    button.style.transform = '';
    list.classList.remove('dragging');
    const at = neighbours(row, sections.hold);
    if (drop && (at.section !== drag.from.section || at.previous !== drag.from.previous || at.next !== drag.from.next)) {
      showHold(Boolean(sections.hold.childElementCount));
      void save(row);
    } else restoreRows();
  }

  function prepare(target: EventTarget | null, source: Press['source'], pointer: number, x: number, y: number) {
    if (press) return;
    blockClick = false;
    const row = rowAt(target);
    if (pending || !row) return;
    const button = row.querySelector('button')!;
    const current: Press = { row, button, source, pointer, x, y, startY: y, unloaded: button.classList.contains('off') };
    press = current;
    if (source === 'touch') current.timer = window.setTimeout(() => start(current), holdTime);
  }

  function move(current: Press, x: number, y: number) {
    current.y = y;
    if (current.drag || Math.hypot(x - current.x, y - current.startY) < slop) return;
    if (current.source === 'touch') finish();
    else start(current);
  }

  list.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'touch' && event.button === 0) {
      prepare(event.target, 'mouse', event.pointerId, event.clientX, event.clientY);
    }
  });
  window.addEventListener('pointermove', event => {
    if (press?.source === 'mouse' && press.pointer === event.pointerId) move(press, event.clientX, event.clientY);
  });
  window.addEventListener('pointerup', event => {
    if (press?.source !== 'mouse' || press.pointer !== event.pointerId) return;
    press.y = event.clientY;
    position(press, false);
    finish(true);
  });
  window.addEventListener('pointercancel', event => {
    if (press?.source === 'mouse' && press.pointer === event.pointerId) finish();
  });
  list.addEventListener('touchstart', event => {
    if (event.touches.length !== 1) return finish();
    const touch = event.changedTouches[0];
    prepare(event.target, 'touch', touch.identifier, touch.clientX, touch.clientY);
  }, { passive: true });
  list.addEventListener('touchmove', event => {
    if (press?.source !== 'touch') return;
    if (event.touches.length !== 1) return finish();
    const touch = event.touches[0];
    if (press.pointer !== touch.identifier) return;
    if (press.drag) {
      if (!event.cancelable) return finish();
      event.preventDefault();
    }
    move(press, touch.clientX, touch.clientY);
  }, { passive: false });
  list.addEventListener('touchend', event => {
    if (press?.source !== 'touch') return;
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === press?.pointer);
    if (!touch) return;
    if (press.drag && event.cancelable) event.preventDefault();
    press.y = touch.clientY;
    position(press, false);
    finish(true);
  }, { passive: false });
  list.addEventListener('touchcancel', () => { if (press?.source === 'touch') finish(); });
  window.addEventListener('blur', () => finish());
  window.addEventListener('pagehide', () => finish());
  list.addEventListener('contextmenu', event => {
    if (rowAt(event.target) && (press?.source === 'touch' || (event as PointerEvent).pointerType === 'touch')) {
      event.preventDefault();
    }
  });
  list.addEventListener('click', event => {
    if (!blockClick || !event.detail) return;
    event.preventDefault();
    event.stopPropagation();
    blockClick = false;
  }, true);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && press?.drag) {
      event.preventDefault();
      finish();
    }
  });
  list.addEventListener('keydown', event => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const row = rowAt(event.target);
    if (!row) return;
    event.preventDefault();
    if (pending || press) return;
    const up = event.key === 'ArrowUp';
    const group = row.parentElement!;
    const adjacent = up ? row.previousElementSibling : row.nextElementSibling;
    if (adjacent) {
      placeRow(group, row, up ? adjacent : adjacent.nextElementSibling);
    } else if (up && group === sections.hold) {
      placeRow(sections.sessions, row, null);
      showHold(Boolean(sections.hold.childElementCount));
    } else if (!up && group === sections.sessions) {
      showHold(true);
      placeRow(sections.hold, row, sections.hold.firstElementChild);
    } else return;
    void save(row, true);
  });

  return {
    render(fresh: boolean) {
      if (press && (!rowAt(press.row) || press.button.classList.contains('off') !== press.unloaded)) finish();
      if (press?.drag) return;
      const confirmed = fresh && pending?.phase === 'refreshing' ? pending : undefined;
      if (confirmed) pending = undefined;
      if (pending) return;
      restoreRows();
      const row = confirmed?.announce;
      const group = row?.parentElement;
      if (row && (group === sections.sessions || group === sections.hold)) {
        if (row.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
        const rank = Array.from(group.children).indexOf(row) + 1;
        const name = row.querySelector('.name')?.textContent;
        const section = group === sections.hold ? divider.textContent : 'Sessions';
        status.textContent = `${name}, ${section}, position ${rank} of ${group.childElementCount}.`;
      }
    },
  };
}
