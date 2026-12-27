import type { MoveSession } from '../shared/messages.ts';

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

function neighbours(row: HTMLElement): MoveSession {
  return {
    previous: (row.previousElementSibling as HTMLElement | null)?.dataset.session ?? null,
    next: (row.nextElementSibling as HTMLElement | null)?.dataset.session ?? null,
  };
}

export function makeSessionArrangement(
  list: HTMLElement, sessions: HTMLElement, status: HTMLElement, restore: () => void,
  refresh: () => void, error: (message: string) => void,
) {
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let press: Press | undefined;
  let blockClick = false;
  let pending: { phase: 'saving' | 'refreshing'; announce?: HTMLLIElement } | undefined;

  function rowAt(target: EventTarget | null) {
    const row = target instanceof Element ? target.closest<HTMLLIElement>('li[data-session]') : null;
    return row?.parentElement === sessions ? row : undefined;
  }

  async function save(row: HTMLLIElement, announce = false) {
    error('');
    status.textContent = '';
    pending = { phase: 'saving', announce: announce ? row : undefined };
    const fallback = 'Could not move the session.';
    try {
      const response = await fetch(`/sessions/${row.dataset.session}/move`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(neighbours(row)),
      });
      if (!response.ok) throw new Error(await response.text() || fallback);
      pending.phase = 'refreshing';
      // This subscription starts after the write. Its first list also arrives for a move
      // that changed the saved order without changing what the server displays.
      refresh();
    } catch (failure) {
      pending = undefined;
      restore();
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
        const remaining = Math.max(0, sessions.getBoundingClientRect().bottom - view.bottom);
        list.scrollTop += Math.min(scrollStep * speed, remaining);
      }
    }
    const bounds = sessions.getBoundingClientRect();
    const height = row.getBoundingClientRect().height;
    const top = Math.max(bounds.top, Math.min(bounds.bottom - height, y - drag.offset));
    const rows = Array.from(sessions.children);
    const from = rows.indexOf(row);
    const to = rows.findIndex(item => top + height / 2 < item.getBoundingClientRect().bottom);
    if (to >= 0 && from !== to) {
      const shifted = reducedMotion.matches ? [] : rows.slice(Math.min(from, to), Math.max(from, to) + 1)
        .filter(item => item !== row).map(item => {
          const button = item.firstElementChild!;
          return { item, button, top: button.getBoundingClientRect().top };
        });
      placeRow(sessions, row, rows[to + Number(from < to)] ?? null);
      for (const { item, button, top } of shifted) {
        button.getAnimations().forEach(animation => animation.cancel());
        button.animate([{ transform: `translateY(${top - item.getBoundingClientRect().top}px)` },
          { transform: 'translateY(0)' }], { duration: slideTime, easing: 'ease-out' });
      }
    }
    button.style.transform = `translateY(${top - row.getBoundingClientRect().top}px)`;
  }

  function start(current: Press) {
    blockClick = true;
    if (current.source === 'mouse') sessions.setPointerCapture(current.pointer);
    const drag = { offset: current.startY - current.row.getBoundingClientRect().top, frame: 0, from: neighbours(current.row) };
    current.drag = drag;
    current.row.classList.add('moving-row');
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
    if (current.source === 'mouse' && sessions.hasPointerCapture(current.pointer)) {
      sessions.releasePointerCapture(current.pointer);
    }
    row.classList.remove('moving-row');
    button.style.transform = '';
    const at = neighbours(row);
    if (drop && (at.previous !== drag.from.previous || at.next !== drag.from.next)) void save(row);
    else restore();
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

  sessions.addEventListener('pointerdown', event => {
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
  sessions.addEventListener('touchstart', event => {
    if (event.touches.length !== 1) return finish();
    const touch = event.changedTouches[0];
    prepare(event.target, 'touch', touch.identifier, touch.clientX, touch.clientY);
  }, { passive: true });
  sessions.addEventListener('touchmove', event => {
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
  sessions.addEventListener('touchend', event => {
    if (press?.source !== 'touch') return;
    const touch = Array.from(event.changedTouches).find(touch => touch.identifier === press?.pointer);
    if (!touch) return;
    if (press.drag && event.cancelable) event.preventDefault();
    press.y = touch.clientY;
    position(press, false);
    finish(true);
  }, { passive: false });
  sessions.addEventListener('touchcancel', () => { if (press?.source === 'touch') finish(); });
  window.addEventListener('blur', () => finish());
  window.addEventListener('pagehide', () => finish());
  sessions.addEventListener('contextmenu', event => {
    if (rowAt(event.target) && (press?.source === 'touch' || (event as PointerEvent).pointerType === 'touch')) {
      event.preventDefault();
    }
  });
  sessions.addEventListener('click', event => {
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
  sessions.addEventListener('keydown', event => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
      (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    const row = rowAt(event.target);
    if (!row) return;
    event.preventDefault();
    if (pending || press) return;
    const up = event.key === 'ArrowUp';
    const adjacent = up ? row.previousElementSibling : row.nextElementSibling;
    if (!adjacent) return;
    placeRow(sessions, row, up ? adjacent : adjacent.nextElementSibling);
    void save(row, true);
  });

  return {
    render(fresh: boolean) {
      if (press && (press.row.parentElement !== sessions || press.button.classList.contains('off') !== press.unloaded)) finish();
      if (press?.drag) return;
      const confirmed = fresh && pending?.phase === 'refreshing' ? pending : undefined;
      if (confirmed) pending = undefined;
      if (pending) return;
      restore();
      const row = confirmed?.announce;
      if (row?.parentElement === sessions) {
        if (row.contains(document.activeElement)) row.scrollIntoView({ block: 'nearest' });
        const rank = Array.from(sessions.children).indexOf(row) + 1;
        const name = row.querySelector('.name')?.textContent;
        status.textContent = `${name}, position ${rank} of ${sessions.childElementCount}.`;
      }
    },
  };
}
