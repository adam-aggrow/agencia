import { tools, type FolderGroup, type StartedSession, type StartSession, type Tool } from '../shared/messages.ts';

function radio(group: string, value: string, name: string, checked: boolean) {
  const label = document.createElement('label');
  label.className = 'pick';
  const input = document.createElement('input');
  input.type = 'radio';
  input.name = group;
  input.value = value;
  input.checked = checked;
  const caption = document.createElement('span');
  caption.textContent = name;
  label.append(input, caption);
  return label;
}

interface FormState {
  folder?: string;
  filter?: AbortController;
  starting: boolean;
}

export function makeNewSession(phone: MediaQueryList, started: (id: string) => void) {
  const form = document.querySelector<HTMLFormElement>('#new')!;
  const find = form.querySelector<HTMLInputElement>('#find')!;
  const folders = form.querySelector('#folders')!;
  const folderMessage = form.querySelector('#folder-message')!;
  const choices = form.querySelector('#tools')!;
  const alert = form.querySelector('#start-error')!;
  const button = form.querySelector<HTMLButtonElement>('#go')!;
  let state: FormState | undefined;

  function updateButton(current: FormState) {
    button.disabled = !current.folder || Boolean(current.filter) || current.starting;
    button.textContent = current.starting ? 'Starting…' : 'Start';
  }

  function showFolders(groups: FolderGroup[], current: FormState, empty: string) {
    const content = document.createDocumentFragment();
    let picked = false;
    for (const group of groups) {
      const heading = document.createElement('h3');
      heading.textContent = group.heading;
      content.append(heading);
      for (const folder of group.folders) {
        const checked = folder.path === current.folder;
        picked ||= checked;
        content.append(radio('folder', folder.path, folder.name, checked));
      }
    }
    folders.replaceChildren(content);
    folderMessage.textContent = groups.length ? '' : empty;
    if (!picked) current.folder = undefined;
  }

  async function filter(current: FormState) {
    current.filter?.abort();
    const request = new AbortController();
    current.filter = request;
    updateButton(current);
    let groups: FolderGroup[] = [];
    const fallback = 'Could not list folders.';
    let empty = find.value ? 'No folder matches.' : 'Type a path to choose a folder.';
    try {
      const query = new URLSearchParams({ find: find.value });
      const response = await fetch(`/folders?${query}`, { signal: request.signal });
      if (response.ok) groups = await response.json();
      else empty = await response.text() || fallback;
    } catch {
      empty = fallback;
    }
    if (state !== current || current.filter !== request) return;
    current.filter = undefined;
    showFolders(groups, current, empty);
    updateButton(current);
  }

  find.addEventListener('input', () => {
    if (state) void filter(state);
  });
  folders.addEventListener('change', event => {
    if (!state || !(event.target instanceof HTMLInputElement)) return;
    state.folder = event.target.value;
    updateButton(state);
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const current = state;
    if (!current?.folder || button.disabled) return;
    const tool = form.querySelector<HTMLInputElement>('input[name=tool]:checked')!.value as Tool;
    const input: StartSession = { folder: current.folder, tool };
    current.starting = true;
    alert.textContent = '';
    updateButton(current);
    const fallback = 'Could not start the session.';
    try {
      const response = await fetch('/sessions', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      if (!response.ok) throw new Error(await response.text() || fallback);
      const session: StartedSession = await response.json();
      if (state === current) started(session.id);
    } catch (error) {
      if (state !== current) return;
      alert.textContent = error instanceof Error && !(error instanceof TypeError) ? error.message : fallback;
      current.starting = false;
      updateButton(current);
    }
  });

  return function setOpen(open: boolean) {
    if (open === Boolean(state)) return;
    form.hidden = !open;
    if (!open) {
      state?.filter?.abort();
      state = undefined;
      return;
    }
    state = { starting: false };
    find.value = '';
    alert.textContent = '';
    folders.replaceChildren();
    folderMessage.textContent = '';
    choices.replaceChildren(...Object.entries(tools).map(([key, name]) => radio('tool', key, name, key === 'claude')));
    void filter(state);
    if (!phone.matches) find.focus();
  };
}
