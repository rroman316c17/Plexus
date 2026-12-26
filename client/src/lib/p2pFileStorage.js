// Use a unique private OPFS entry, never the supplied remote name as a path.
export function safeFileName(name) {
  return Array.from(name, char => char.charCodeAt(0) < 32 || '\\/:*?"<>|'.includes(char) ? '_' : char)
    .join('').slice(0, 200) || 'file';
}

export async function createReceiveStorage(name, {
  picker = globalThis.window?.showSaveFilePicker?.bind(globalThis.window),
  storage = globalThis.navigator?.storage,
  urls = URL,
  uniqueId = () => crypto.randomUUID(),
} = {}) {
  const suggestedName = safeFileName(name);
  if (typeof picker === 'function') {
    // No await before the picker: it requires transient user activation.
    const handle = await picker({ suggestedName });
    return { writable: await handle.createWritable(), async prepareDownload() { return null; }, async discard() {} };
  }
  if (typeof storage?.getDirectory !== 'function' || typeof urls?.createObjectURL !== 'function'
      || typeof urls?.revokeObjectURL !== 'function') {
    throw new Error('Браузер не поддерживает потоковое сохранение P2P-файлов. Используйте HTTPS или localhost и совместимый браузер.');
  }

  let directory;
  let key;
  let url;
  let removed = false;
  async function discard() {
    if (!removed && directory && key) {
      try { await directory.removeEntry(key); }
      catch (error) { if (error.name !== 'NotFoundError') throw error; }
      removed = true;
    }
    if (url) { urls.revokeObjectURL(url); url = null; }
  }
  try {
    const root = await storage.getDirectory();
    directory = await root.getDirectoryHandle('plexus-p2p', { create: true });
    key = 'transfer-' + uniqueId();
    const handle = await directory.getFileHandle(key, { create: true });
    if (typeof handle.createWritable !== 'function' || typeof handle.getFile !== 'function') {
      throw new Error('Браузер не поддерживает потоковую запись в OPFS');
    }
    const writable = await handle.createWritable();
    return {
      writable,
      async prepareDownload(expectedSize) {
        const file = await handle.getFile();
        if (file.size !== expectedSize) throw new Error('Размер сохранённого файла не совпадает');
        url = urls.createObjectURL(file);
        return { id: key, name: suggestedName, url, size: file.size };
      },
      discard,
    };
  } catch (error) {
    try { await discard(); } catch { /* Preserve the initial storage error. */ }
    if (['SecurityError', 'NotAllowedError', 'InvalidStateError', 'UnknownError'].includes(error.name)) {
      throw new Error('Локальное хранилище OPFS недоступно. Проверьте защищённый контекст, настройки браузера и приватный режим.');
    }
    throw error;
  }
}
