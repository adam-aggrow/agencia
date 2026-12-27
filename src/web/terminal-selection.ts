import type { Terminal } from '@xterm/xterm';

// Give a second click the usual desktop double-click interval before sending the first to tmux.
const doubleClickInterval = 500;

type SelectionTerminal = Pick<Terminal,
  'element' | 'textarea' | 'options' | 'onKey' | 'hasSelection' | 'getSelection' | 'clearSelection'> & {
  modes: Pick<Terminal['modes'], 'mouseTrackingMode'>;
};

function overrideMouseSelection(terminal: SelectionTerminal, force: (event: MouseEvent) => boolean | undefined) {
  // xterm 6 has no public force-selection hook. Both its selector and mouse reporter consult this method.
  // If it goes away, leave the original events alone so tmux can handle them as usual.
  const service = (terminal as { _core?: { _selectionService?: {
    shouldForceSelection(event: MouseEvent): boolean;
  } } })._core?._selectionService;
  if (typeof service?.shouldForceSelection !== 'function') return false;
  const original = service.shouldForceSelection;
  try {
    service.shouldForceSelection = function (event) {
      return force(event) ?? original.call(this, event);
    };
    return true;
  } catch {
    return false;
  }
}

export function installSelection(terminal: SelectionTerminal, mac: boolean, prepareLink?: (event: MouseEvent) => boolean) {
  const element = terminal.element!;
  const textarea = terminal.textarea!;
  const document = element.ownerDocument;
  let snapshot: string | undefined;
  let clearAfterCopy = false;
  let touch = false;
  let press: { event: MouseEvent; dragged: boolean; forward: boolean } | undefined;
  let pendingClick: { up: MouseEvent; run: () => void; timer: ReturnType<typeof setTimeout> } | undefined;
  let dispatching: { event: MouseEvent; select: boolean; consulted: boolean } | undefined;
  let canForce = overrideMouseSelection(terminal, event => {
    if (dispatching?.event !== event) return;
    dispatching.consulted = true;
    return dispatching.select;
  });
  const altClickMovesCursor = terminal.options.altClickMovesCursor;
  if (canForce) terminal.options.altClickMovesCursor = false;

  function clear() {
    if (snapshot !== undefined) textarea.value = '';
    snapshot = undefined;
    clearAfterCopy = false;
    if (terminal.hasSelection()) terminal.clearSelection();
  }

  function offerBrowserSelection() {
    if (snapshot === undefined) return;
    // A real textarea selection enables the browser's copy shortcut and context menu on plain HTTP.
    textarea.value = snapshot || ' ';
    textarea.select();
  }

  function dispatchPress(event: MouseEvent, select: boolean, target: EventTarget) {
    const dispatch = { event, select, consulted: false };
    dispatching = dispatch;
    try {
      // Keep the original target: xterm tracks links on the screen inside its main element.
      target.dispatchEvent(event);
    } finally {
      dispatching = undefined;
    }
    return dispatch.consulted;
  }

  function cancelClick() {
    const click = pendingClick;
    pendingClick = undefined;
    if (click) clearTimeout(click.timer);
    return click;
  }

  function finishClick() {
    cancelClick()?.run();
  }

  document.addEventListener('pointerdown', event => {
    touch = event.pointerType === 'touch';
    if (!element.contains(event.target as Node)) {
      finishClick();
      clear();
    }
  }, { capture: true });

  element.addEventListener('mousedown', event => {
    if (dispatching || event.button !== 0 || event.detail === 0) return;
    const onLink = prepareLink?.(event);
    if (touch && !onLink) return;
    if (event.detail === 1) finishClick();
    else cancelClick();
    clear();
    const tracking = terminal.modes.mouseTrackingMode !== 'none';
    press = { event, dragged: false, forward: canForce && tracking && !touch };
    if (!canForce) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    // Drop Shift on the local event so xterm starts a fresh selection even with mouse reporting off.
    const { clientX, clientY, detail, buttons, altKey, ctrlKey, metaKey, shiftKey } = event;
    const consulted = dispatchPress(new MouseEvent('mousedown', {
      bubbles: true, cancelable: true, clientX, clientY, detail, buttons, altKey, ctrlKey, metaKey, shiftKey: tracking && shiftKey,
    }), true, event.target!);
    if (tracking && !consulted) {
      press.forward = canForce = false;
      terminal.options.altClickMovesCursor = altClickMovesCursor;
    }
  }, { capture: true });

  document.addEventListener('mousemove', event => {
    if (press && (event.clientX !== press.event.clientX || event.clientY !== press.event.clientY)) press.dragged = true;
  }, { capture: true });
  document.addEventListener('mouseup', event => {
    if (event.button !== 0 || !press) return;
    const { event: down, dragged, forward } = press;
    press = undefined;
    if (terminal.hasSelection()) {
      snapshot = terminal.getSelection();
      offerBrowserSelection();
    }
    if (down.detail !== 1 || dragged || snapshot !== undefined || event.clientX !== down.clientX || event.clientY !== down.clientY) return;
    pendingClick = {
      up: event,
      timer: setTimeout(finishClick, doubleClickInterval),
      run: () => {
        if (!forward || terminal.modes.mouseTrackingMode === 'none') return;
        dispatchPress(new MouseEvent('mousedown', down), false, down.target!);
        down.target!.dispatchEvent(new MouseEvent('mouseup', event));
      },
    };
  }, { capture: true });

  element.addEventListener('contextmenu', offerBrowserSelection);
  element.addEventListener('mousedown', event => {
    // Firefox opens xterm's context menu on mousedown.
    if (event.button === 2) offerBrowserSelection();
  });
  element.addEventListener('copy', event => {
    if (snapshot === undefined || !event.clipboardData) return;
    // xterm normally fills the copy event first. Restore the text at mouseup if the buffer was redrawn.
    if (!event.defaultPrevented || snapshot !== terminal.getSelection()) {
      event.clipboardData.setData('text/plain', snapshot);
      event.preventDefault();
    }
    if (clearAfterCopy) clear();
  });

  function allowKey(event: KeyboardEvent) {
    if (event.type === 'keyup') clearAfterCopy = false;
    if (event.type !== 'keydown') return true;
    finishClick();
    if (event.altKey || event.key.toLowerCase() !== 'c') return true;
    if (mac && event.metaKey && !event.ctrlKey) return false;
    if (snapshot === undefined || !event.ctrlKey || event.metaKey) return true;
    if (event.shiftKey) {
      // Browsers that deliver this shortcut can invoke the same copy event as the menu.
      if (document.execCommand('copy')) event.preventDefault();
      return false;
    }
    if (mac) return true;
    clearAfterCopy = true;
    return false;
  }

  terminal.onKey(clear);
  return {
    allowKey, clear,
    activateLink(event: MouseEvent, open: () => void) {
      // xterm activates on mouseup, after our capture listener has queued the single click.
      if (pendingClick?.up === event) pendingClick.run = open;
    },
    reset() { cancelClick(); press = undefined; clear(); },
  };
}
