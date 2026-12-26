import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, json, uploadMultipart, downloadAttachment } from '../lib/api.js';
import { subscribeChannel } from '../lib/socket.js';

const MAX_TEXT = 4000;
const MAX_FILE_BYTES = 25000000;
const formatter = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'short', timeStyle: 'short' });
const sizeFormatter = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });

function validText(text, allowEmpty = false) {
  return (allowEmpty || /[^\s\p{White_Space}]/u.test(text)) && !text.includes('\0') && [...text].length <= MAX_TEXT;
}

function formatSize(bytes) {
  if (bytes < 1000) return `${sizeFormatter.format(bytes)} Б`;
  if (bytes < 1000000) return `${sizeFormatter.format(bytes / 1000)} КБ`;
  return `${sizeFormatter.format(bytes / 1000000)} МБ`;
}

function newest(first, second) {
  if (!first) return second;
  if (!second) return first;
  return Date.parse(first.editedAt ?? first.createdAt) > Date.parse(second.editedAt ?? second.createdAt) ? first : second;
}

function errorText(error) {
  return error?.status ? error.message : 'Не удалось связаться с сервером. Попробуй ещё раз.';
}

export default function ChatView({ communityId, channel, user, role }) {
  const [messages, setMessages] = useState([]);
  const [nextBeforeId, setNextBeforeId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [olderLoading, setOlderLoading] = useState(false);
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState(null);
  const [selectedFile, setSelectedFile] = useState(null);
  const [uploadProgress, setUploadProgress] = useState(null);
  const [downloads, setDownloads] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [connectionNotice, setConnectionNotice] = useState('');
  const sessionRef = useRef(null);
  const fileInputRef = useRef(null);
  const historyRef = useRef(null);
  const scrollIntent = useRef(null);
  const channelId = channel.id;
  const text = editing == null ? draft : editing.text;
  const allowEmpty = editing == null ? Boolean(selectedFile) : editing.hasAttachment;
  const canSubmit = validText(text, allowEmpty);

  useLayoutEffect(() => {
    const history = historyRef.current;
    const intent = scrollIntent.current;
    scrollIntent.current = null;
    if (!history || !intent) return;
    if (intent.bottom) history.scrollTop = history.scrollHeight;
    else history.scrollTop = intent.top + history.scrollHeight - intent.height;
  }, [messages]);

  useEffect(() => {
    const path = `/api/communities/${communityId}/channels/${channelId}/messages`;
    const session = {
      active: true, path, messages: new Map(), changes: new Map(), deleted: new Set(),
      lifetime: new AbortController(), latest: null, older: null, cursor: null, generation: 0, busy: false, downloads: new Set(),
    };
    sessionRef.current = session;

    function renderMessages() {
      if (session.active) setMessages([...session.messages.values()].sort((a, b) => a.id - b.id));
    }

    function mergePage(page, replace) {
      if (replace) session.messages.clear();
      for (const message of page) {
        const id = message.id;
        if (session.deleted.has(id)) continue;
        const candidate = newest(message, session.changes.get(id)?.message);
        session.messages.set(id, newest(candidate, session.messages.get(id)));
      }
      // Created messages received during a latest-page request may not be in its snapshot.
      if (replace) for (const [id, change] of session.changes) {
        if (change.created && !session.deleted.has(id)) {
          session.messages.set(id, newest(session.messages.get(id), change.message));
        }
      }
    }

    function apply(kind, value) {
      if (!session.active) return;
      const history = historyRef.current;
      if (history && history.scrollHeight - history.scrollTop - history.clientHeight < 80) scrollIntent.current = { bottom: true };
      if (kind === 'deleted') {
        session.deleted.add(value);
        session.changes.delete(value);
        session.messages.delete(value);
      } else {
        if (!value || value.channelId !== channelId || session.deleted.has(value.id)) return;
        const previous = session.changes.get(value.id);
        const message = newest(newest(previous?.message, session.messages.get(value.id)), value);
        session.changes.set(value.id, { message, created: kind === 'created' || previous?.created });
        if (kind === 'created' || session.messages.has(value.id)) session.messages.set(value.id, message);
      }
      renderMessages();
    }

    function clearInaccessible() {
      session.messages.clear();
      session.changes.clear();
      session.cursor = null;
      setNextBeforeId(null);
      renderMessages();
    }

    async function loadLatest() {
      if (!session.active) return;
      session.latest?.abort();
      session.older?.abort();
      session.older = null;
      const request = new AbortController();
      session.latest = request;
      session.generation += 1;
      session.changes.clear();
      session.cursor = null;
      setNextBeforeId(null);
      setOlderLoading(false);
      setLoading(true);
      setError('');
      try {
        const data = await api(path, { signal: request.signal });
        if (!session.active || session.latest !== request) return;
        mergePage(data.messages, true);
        session.cursor = data.nextBeforeId;
        setNextBeforeId(session.cursor);
        scrollIntent.current = { bottom: true };
        renderMessages();
      } catch (failure) {
        if (!session.active || session.latest !== request || request.signal.aborted) return;
        if (failure.status === 403 || failure.status === 404) clearInaccessible();
        setError(errorText(failure));
      } finally {
        if (session.active && session.latest === request) {
          session.latest = null;
          setLoading(false);
        }
      }
    }

    async function loadOlder() {
      if (!session.active || session.older || session.latest || session.cursor == null) return;
      const request = new AbortController();
      session.older = request;
      setOlderLoading(true);
      setError('');
      try {
        const data = await api(`${path}?beforeId=${session.cursor}`, { signal: request.signal });
        if (!session.active || session.older !== request) return;
        const history = historyRef.current;
        if (history) scrollIntent.current = { top: history.scrollTop, height: history.scrollHeight };
        mergePage(data.messages, false);
        session.cursor = data.nextBeforeId;
        setNextBeforeId(session.cursor);
        renderMessages();
      } catch (failure) {
        if (!session.active || session.older !== request || request.signal.aborted) return;
        if (failure.status === 403 || failure.status === 404) clearInaccessible();
        setError(errorText(failure));
      } finally {
        if (session.active && session.older === request) {
          session.older = null;
          setOlderLoading(false);
        }
      }
    }

    session.apply = apply;
    session.loadLatest = loadLatest;
    session.loadOlder = loadOlder;
    void loadLatest();
    const unsubscribe = subscribeChannel(communityId, channelId, {
      onJoined: () => { setConnectionNotice(''); void loadLatest(); },
      onDisconnected: () => setConnectionNotice('Связь с чатом потеряна. История обновится после переподключения.'),
      onError: message => setConnectionNotice(message),
      onCreated: message => apply('created', message),
      onUpdated: message => apply('updated', message),
      onDeleted: id => apply('deleted', id),
    });

    return () => {
      session.active = false;
      session.latest?.abort();
      session.older?.abort();
      session.lifetime.abort();
      unsubscribe();
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, [communityId, channelId]);

  function changeDraft(value) {
    const limited = [...value].slice(0, MAX_TEXT).join('');
    if (editing == null) setDraft(limited);
    else setEditing(current => current ? { ...current, text: limited } : current);
  }

  function chooseFile(event) {
    const file = event.target.files?.[0];
    // Reset the native input so the same file can be selected again.
    event.target.value = '';
    if (!file || busy || editing != null) return;
    if (file.size > MAX_FILE_BYTES) {
      setSelectedFile(null);
      setError('Размер файла не должен превышать 25 000 000 байт (25 МБ).');
      return;
    }
    setSelectedFile(file);
    setError('');
  }

  async function mutate(method, id, text, file = null) {
    const session = sessionRef.current;
    if (!session?.active || session.busy) return false;
    session.busy = true;
    const generation = session.generation;
    setBusy(true);
    setError('');
    try {
      let data;
      if (method === 'POST' && file) {
        const body = new FormData();
        body.append('text', text);
        body.append('file', file, file.name);
        setUploadProgress({ percent: 0 });
        data = await uploadMultipart(session.path, body, {
          signal: session.lifetime.signal,
          onProgress: percent => { if (session.active) setUploadProgress({ percent }); },
        });
      } else {
        data = await api(id == null ? session.path : `${session.path}/${id}`, {
          ...(method === 'DELETE' ? { method } : json(method, { text })), signal: session.lifetime.signal,
        });
      }
      if (!session.active) return false;
      if (generation !== session.generation) {
        // A reconnect started another snapshot while this mutation was pending.
        // Re-read rather than adding a potentially outdated response to it.
        void session.loadLatest();
      } else if (method === 'DELETE') session.apply('deleted', id);
      else session.apply(method === 'POST' ? 'created' : 'updated', data.message);
      return true;
    } catch (failure) {
      if (session.active) setError(errorText(failure));
      return false;
    } finally {
      session.busy = false;
      if (session.active) { setBusy(false); setUploadProgress(null); }
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (!canSubmit) {
      setError('Сообщение должно содержать от 1 до 4000 символов или вложение.');
      return;
    }
    if (editing == null && selectedFile?.size > MAX_FILE_BYTES) {
      setError('Размер файла не должен превышать 25 000 000 байт (25 МБ).');
      return;
    }
    if (await mutate(editing == null ? 'POST' : 'PATCH', editing?.id ?? null, text, editing == null ? selectedFile : null)) {
      if (editing == null) { setDraft(''); setSelectedFile(null); }
      else setEditing(null);
    }
  }

  async function remove(message) {
    if (!window.confirm('Удалить сообщение?')) return;
    if (await mutate('DELETE', message.id) && editing?.id === message.id) setEditing(null);
  }

  async function download(attachment) {
    const session = sessionRef.current;
    const id = attachment.id;
    if (!session?.active || session.downloads.has(id)) return;
    session.downloads.add(id);
    setDownloads(new Set(session.downloads));
    try {
      const blob = await downloadAttachment(id, session.lifetime.signal);
      if (!session.active) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = attachment.originalName;
      document.body.appendChild(link);
      try { link.click(); }
      finally { link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 60000); }
    } catch (failure) {
      if (session.active) setError(errorText(failure));
    } finally {
      session.downloads.delete(id);
      if (session.active) setDownloads(new Set(session.downloads));
    }
  }

  return (
    <article className="panel chat-panel">
      <header className="chat-header"><h3># {channel.name}</h3></header>
      {connectionNotice && <p className="muted chat-status" role="status">{connectionNotice}</p>}
      {error && <div className="chat-error" role="alert">{error} <button type="button" onClick={() => sessionRef.current?.loadLatest()}>Обновить историю</button></div>}
      <div className="chat-history" ref={historyRef} aria-label="История сообщений">
        {nextBeforeId != null && <button type="button" className="chat-older" disabled={olderLoading || loading}
          onClick={() => sessionRef.current?.loadOlder()}>{olderLoading ? 'Загрузка…' : 'Загрузить более ранние сообщения'}</button>}
        {loading && <p className="muted chat-status">Загрузка истории…</p>}
        {!loading && !messages.length && !error && <p className="muted chat-status">В этом канале пока нет сообщений.</p>}
        {messages.map(message => {
          const own = message.author.id === user.id;
          const canDelete = own || role === 'moderator' || role === 'admin';
          return <div className="chat-message" key={message.id}>
            <div className="chat-message-header">
              <div className="chat-author"><strong>{message.author.displayName}</strong> <small>@{message.author.username}</small></div>
              <time dateTime={message.createdAt}>{formatter.format(new Date(message.createdAt))}</time>
              {message.editedAt && <small className="chat-edited">изменено</small>}
            </div>
            {message.text && <p className="chat-text">{message.text}</p>}
            {message.attachment && <div className="chat-attachment">
              <div className="chat-file-details"><strong>{message.attachment.originalName}</strong>
                <small className="muted">{formatSize(message.attachment.sizeBytes)}</small></div>
              <button type="button" disabled={downloads.has(message.attachment.id)} onClick={() => download(message.attachment)}>
                {downloads.has(message.attachment.id) ? 'Скачивание…' : 'Скачать'}</button>
            </div>}
            {(own || canDelete) && <div className="chat-message-actions">
              {own && <button type="button" disabled={busy} onClick={() => { setEditing({ id: message.id, text: message.text, hasAttachment: Boolean(message.attachment) }); setError(''); }}>Изменить</button>}
              {canDelete && <button type="button" className="danger" disabled={busy} onClick={() => remove(message)}>Удалить</button>}
            </div>}
          </div>;
        })}
      </div>
      <form className="chat-compose" onSubmit={submit}>
        {editing != null && <div className="chat-editing"><span>Редактирование сообщения</span><button type="button" disabled={busy}
          onClick={() => setEditing(null)}>Отмена</button></div>}
        {editing == null && selectedFile && <div className="chat-attachment chat-selected-file">
          <div className="chat-file-details"><strong>{selectedFile.name}</strong><small className="muted">{formatSize(selectedFile.size)}</small></div>
          <button type="button" disabled={busy} onClick={() => setSelectedFile(null)}>Убрать</button>
        </div>}
        {uploadProgress && <div className="chat-upload" role="status">
          <span>{uploadProgress.percent == null ? 'Загрузка файла…' : uploadProgress.percent === 100
            ? 'Файл передан, сохранение…' : `Загрузка файла: ${uploadProgress.percent}%`}</span>
          <progress aria-label="Прогресс загрузки" max={100} value={uploadProgress.percent ?? undefined} />
        </div>}
        <textarea aria-label={editing == null ? 'Текст сообщения' : 'Новый текст сообщения'} rows={3} value={text}
          onChange={event => changeDraft(event.target.value)} placeholder="Написать сообщение…" disabled={busy} />
        <div className="chat-compose-actions">
          {editing == null && <><input type="file" ref={fileInputRef} hidden onChange={chooseFile} aria-label="Выбрать локальный файл" />
            <button type="button" disabled={busy} onClick={() => fileInputRef.current?.click()}>Прикрепить файл</button></>}
          <small className="muted">{[...text].length} / {MAX_TEXT}</small>
          <button className="primary" disabled={busy || !canSubmit}>{editing == null ? 'Отправить' : 'Сохранить'}</button>
        </div>
      </form>
    </article>
  );
}
