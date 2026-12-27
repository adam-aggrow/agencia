import type { Agent } from '../shared/messages.ts';

interface Edit {
  agent: Agent;
  field: HTMLInputElement;
}

export function makeRenameSession(focusTerminal: () => boolean) {
  const title = document.querySelector('#title')!;
  const plain = document.querySelector<HTMLElement>('#plain-title')!;
  const button = document.querySelector<HTMLButtonElement>('#rename')!;
  const label = button.querySelector('span')!;
  const alert = document.querySelector('#rename-error')!;
  const saving = new Set<string>();
  let selected: string | undefined;
  let session: Agent | undefined;
  let edit: Edit | undefined;

  function showTitle() {
    plain.hidden = Boolean(session);
    button.hidden = !session || Boolean(edit);
    button.disabled = Boolean(session && saving.has(session.id));
  }

  function close() {
    const previous = edit;
    edit = undefined;
    previous?.field.remove();
    alert.textContent = '';
    showTitle();
  }

  function finish(current: Edit, fromKeyboard: boolean) {
    const restoreFocus = fromKeyboard && document.activeElement === current.field;
    close();
    if (restoreFocus && !focusTerminal()) button.focus();
  }

  async function save(current: Edit, fromEnter = false) {
    const { agent, field } = current;
    if (edit !== current || saving.has(agent.id)) return;
    alert.textContent = '';
    field.removeAttribute('aria-invalid');
    const trimmed = field.value.trim();
    if (!trimmed || trimmed === agent.name || field.value === agent.name) {
      finish(current, fromEnter);
      return;
    }

    saving.add(agent.id);
    field.readOnly = true;
    let message = '';
    try {
      const response = await fetch(`/sessions/${agent.id}/rename`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: field.value }),
      });
      if (!response.ok) message = await response.text() || 'Could not rename the session.';
    } catch {
      message = 'Could not rename the session.';
    } finally {
      saving.delete(agent.id);
      if (edit === current) {
        if (message) {
          field.readOnly = false;
          field.setAttribute('aria-invalid', 'true');
          alert.textContent = message;
        } else {
          finish(current, fromEnter);
        }
      }
      showTitle();
    }
  }

  button.addEventListener('click', () => {
    if (!session || edit || saving.has(session.id)) return;
    const field = document.createElement('input');
    field.value = session.name;
    field.setAttribute('aria-label', 'Session name');
    field.setAttribute('aria-describedby', 'rename-error');
    field.autocomplete = 'off';
    field.spellcheck = false;
    const current = { agent: session, field };
    edit = current;
    field.addEventListener('blur', () => void save(current));
    field.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.isComposing || (event.key !== 'Enter' && event.key !== 'Escape')) return;
      event.preventDefault();
      if (field.readOnly) return;
      if (event.key === 'Enter') void save(current, true);
      else finish(current, true);
    });
    title.append(field);
    showTitle();
    field.focus();
    field.select();
  });

  return function show(id: string | undefined, agent: Agent | undefined, name: string) {
    const next = agent && agent.group !== 'other' ? agent : undefined;
    if (edit && id !== selected) void save(edit);
    if (id !== selected || edit && (!next || edit.agent.live !== next.live)) close();
    selected = id;
    session = next;
    if (session) {
      if (label.textContent !== name) label.textContent = name;
      const description = `Rename ${name}`;
      if (button.getAttribute('aria-label') !== description) button.setAttribute('aria-label', description);
    } else if (plain.textContent !== name) {
      plain.textContent = name;
    }
    showTitle();
  };
}
