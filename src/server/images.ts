import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { imageExtensions, type SavedImage } from '../shared/messages.ts';
import { SessionError } from './sessions.ts';

// Allow large screenshots while bounding the disk space a single paste can use.
const maxBytes = 100_000_000;
// Give agents 30 days to reopen an image referenced in the conversation.
const retention = 30 * 24 * 60 * 60 * 1_000;
const imageName = new RegExp(`^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\\.(${Object.values(imageExtensions).join('|')})$`);

function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== 'ENOENT') throw error;
}

export function createImageStore({ home = homedir(), env = process.env } = {}) {
  const cache = env.XDG_CACHE_HOME;
  const directory = join(cache && isAbsolute(cache) ? cache : join(home, '.cache'), 'agencia', 'images');

  async function clean() {
    try {
      const folder = await lstat(directory).catch(ignoreMissing);
      if (!folder?.isDirectory()) return;
      const cutoff = Date.now() - retention;
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !imageName.test(entry.name)) continue;
        const path = join(directory, entry.name);
        const file = await lstat(path).catch(ignoreMissing);
        if (file?.isFile() && file.mtimeMs < cutoff) await unlink(path).catch(ignoreMissing);
      }
    } catch (error) {
      console.error('Could not clean up pasted images.', error);
    }
  }

  async function save(request: IncomingMessage): Promise<SavedImage> {
    const type = request.headers['content-type']?.split(';')[0].trim().toLowerCase();
    if (!type || !Object.hasOwn(imageExtensions, type)) {
      throw new SessionError('Only PNG, JPEG, GIF and WebP images can be pasted.', 415);
    }
    const tooLarge = () => new SessionError('This image is larger than 100 MB.', 413);
    if (Number(request.headers['content-length']) > maxBytes) throw tooLarge();

    await mkdir(directory, { recursive: true, mode: 0o700 });
    const folder = await lstat(directory);
    if (!folder.isDirectory()) throw new Error('The image cache is not a directory.');
    if ((folder.mode & 0o777) !== 0o700) await chmod(directory, 0o700);

    const extension = imageExtensions[type as keyof typeof imageExtensions];
    const path = join(directory, `${randomUUID()}.${extension}`);
    const file = await open(path, 'wx', 0o600);
    try {
      try {
        await file.chmod(0o600);
        let size = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > maxBytes) throw tooLarge();
          await file.writeFile(chunk);
        }
      } finally {
        await file.close();
      }
      await clean();
      if (!request.complete || request.socket.destroyed) throw new Error('The image upload was interrupted.');
      return { paste: path };
    } catch (error) {
      await unlink(path).catch(failure => console.error('Could not remove an unfinished image.', failure));
      throw error;
    }
  }

  return { clean, save };
}
