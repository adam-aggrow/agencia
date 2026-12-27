import type { Agent, StartedSession } from '../shared/messages.ts';

type Action = 'unload' | 'reload' | 'remove' | 'read';

export function makeSavedSessions(
  changed: () => void,
  reloaded: (from: string, id: string) => void,
  afterRemove: (id: string) => () => void,
  afterRead: () => void,
) {
  const read = document.querySelector<HTMLButtonElement>('#read')!;
  const unload = document.querySelector<HTMLButtonElement>('#unload')!;
  const reload = document.querySelector<HTMLButtonElement>('#reload')!;
  const remove = document.querySelector<HTMLButtonElement>('#remove')!;
  const choices = document.querySelector<HTMLElement>('#saved-choices')!;
  const headerError = document.querySelector('#unload-error')!;
  const savedError = document.querySelector('#saved-error')!;
  const ask = document.querySelector<HTMLDialogElement>('#ask')!;
  const askTitle = document.querySelector('#ask-title')!;
  const askDetail = document.querySelector('#ask-detail')!;
  const pending = new Map<string, { action: Action; done?: boolean }>();
  let view: { id?: string; agent?: Agent } = {};

  async function act(action: Action) {
    const current = view;
    const id = current.id;
    if (!id || pending.has(id)) return;
    const operation: { action: Action; done?: boolean } = { action };
    const removed = action === 'remove' ? afterRemove(id) : undefined;
    const alert = action === 'read' || action === 'unload' ? headerError : savedError;
    alert.textContent = '';
    pending.set(id, operation);
    changed();

    if (action === 'read') afterRead();
    const fallback = action === 'read' ? 'Could not mark the session as read.' : `Could not ${action} the session.`;
    try {
      const response = await fetch(`/sessions/${id}/${action}`, { method: 'POST' });
      if (!response.ok) throw new Error(await response.text() || fallback);
      if (action === 'reload') {
        const session: StartedSession = await response.json();
        if (current === view) reloaded(id, session.id);
      } else if (action === 'remove' && current === view) {
        removed?.();
      }
      operation.done = action === 'unload';
    } catch (error) {
      // When the connection drops, the browser throws a TypeError with its own wording.
      if (current === view) alert.textContent = error instanceof Error && !(error instanceof TypeError) ? error.message : fallback;
    } finally {
      if (!operation.done || view.agent?.id === id && view.agent.status === 'unloaded') pending.delete(id);
      changed();
    }
  }

  read.addEventListener('click', () => void act('read'));
  unload.addEventListener('click', () => {
    const agent = view.agent;
    if (!agent?.live || pending.has(agent.id)) return;
    if (agent.midTask === false) {
      void act('unload');
      return;
    }
    askTitle.textContent = `Unload ${agent.name}?`;
    const work = agent.midTask ? 'It’s in the middle of something.' : 'It may be in the middle of something.';
    askDetail.textContent = `${work} The conversation is kept, but the work in progress stops.`;
    ask.showModal();
  });
  document.querySelector('#cancel-unload')!.addEventListener('click', () => ask.close());
  document.querySelector('#confirm-unload')!.addEventListener('click', () => {
    ask.close();
    if (view.agent?.live) void act('unload');
  });
  reload.addEventListener('click', () => void act('reload'));
  remove.addEventListener('click', () => void act('remove'));

  function show(id: string | undefined, agent: Agent | undefined, waitingForReload: boolean) {
    if (id !== view.id) {
      if (ask.open) ask.close();
      view = { id };
      headerError.textContent = savedError.textContent = '';
    }
    view.agent = agent;
    if (ask.open && !agent?.live) ask.close();

    const action = waitingForReload ? 'reload' : id === undefined ? undefined : pending.get(id)?.action;
    read.hidden = agent?.status !== 'needs' && agent?.status !== 'done';
    read.disabled = Boolean(action);
    unload.hidden = !agent?.live;
    unload.disabled = Boolean(action);
    unload.textContent = action === 'unload' ? 'Unloading…' : 'Unload';
    choices.hidden = agent?.status !== 'unloaded';
    reload.disabled = remove.disabled = Boolean(action);
    reload.textContent = action === 'reload' ? 'Reloading…' : 'Reload';
  }

  return {
    show,
    pending: (id: string) => pending.has(id),
    updated(agents: Agent[]) {
      for (const [id, operation] of pending) {
        if (operation.done && !agents.some(agent => agent.id === id && agent.live)) pending.delete(id);
      }
    },
  };
}
