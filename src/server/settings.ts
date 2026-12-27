import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export async function readStartingFolders(home: string, env: NodeJS.ProcessEnv): Promise<string[] | undefined> {
  const config = env.XDG_CONFIG_HOME;
  const file = join(config && isAbsolute(config) ? config : join(home, '.config'), 'agencia', 'config.json');

  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`Could not read ${file}.`);
  }

  let settings: { folders?: unknown } | null;
  try {
    settings = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }

  const folders = settings?.folders;
  if (folders === undefined) return;
  if (!Array.isArray(folders) || !folders.every(path => typeof path === 'string' && !path.includes('\0') &&
    (isAbsolute(path) || path === '~' || path.startsWith('~/')))) {
    throw new Error(`In ${file}, folders must be a list of full paths, ~, or paths starting with ~/.`);
  }
  return folders;
}
