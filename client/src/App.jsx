import { useCallback, useEffect, useRef, useState } from 'react';
import AdminPanel from './components/AdminPanel.jsx';
import AuthScreen from './components/AuthScreen.jsx';
import CommunitySidebar from './components/CommunitySidebar.jsx';
import CommunityView from './components/CommunityView.jsx';
import Notice from './components/Notice.jsx';
import P2PFilePanel from './components/P2PFilePanel.jsx';
import P2PAudioPanel from './components/P2PAudioPanel.jsx';
import { createAudioController } from './lib/p2pAudioController.js';
import { createP2PSlot } from './lib/p2pSlot.js';
import { createFileController } from './lib/p2pFileController.js';
import { api, json } from './lib/api.js';
import { clearToken, getToken } from './lib/auth.js';
import { closeSocket, getSocket, subscribeCommunity } from './lib/socket.js';

export default function App() {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(Boolean(getToken()));
  const [notice, setNotice] = useState(null);
  const [communities, setCommunities] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [community, setCommunity] = useState(null);
  const [channels, setChannels] = useState([]);
  const [members, setMembers] = useState([]);
  const [adminOpen, setAdminOpen] = useState(false);
  const selectionRequest = useRef(null);
  const [p2pState, setP2PState] = useState(null);
  const [p2pDownloads, setP2PDownloads] = useState([]);
  const p2pController = useRef(null);
  const audioController = useRef(null);
  const [audioState, setAudioState] = useState(null);
  const directFileInput = useRef(null);
  const directFileTarget = useRef(null);
  const userId = user?.id;
  const p2pBusy = Boolean((p2pState && !['completed', 'cancelled', 'error'].includes(p2pState.stage))
    || (audioState && !['ended', 'error'].includes(audioState.stage)));

  useEffect(() => {
    if (!userId) return undefined;
    const socket = getSocket();
    const slot = createP2PSlot();
    const controller = createFileController(socket, setP2PState, setP2PDownloads, slot);
    const audio = createAudioController(socket, setAudioState, slot);
    audioController.current = audio;
    p2pController.current = controller;
    return () => {
      controller.dispose();
      audio.dispose();
      if (audioController.current === audio) audioController.current = null;
      if (p2pController.current === controller) p2pController.current = null;
    };
  }, [userId]);

  function chooseDirectFile(member) {
    if (!p2pController.current || p2pController.current.busy || audioController.current?.busy) return;
    directFileTarget.current = member;
    directFileInput.current?.click();
  }

  function directFileChosen(event) {
    const file = event.target.files?.[0];
    const target = directFileTarget.current;
    event.target.value = '';
    directFileTarget.current = null;
    if (file && target) {
      if (audioController.current?.busy || p2pController.current?.busy) notify('Пользователь уже участвует в P2P-сеансе', 'error');
      else void p2pController.current?.start(target, file);
    }
  }

  const notify = useCallback((text, kind = 'info') => setNotice({ text, kind, id: Date.now() }), []);

  const logout = useCallback(() => {
    selectionRequest.current = null;
    p2pController.current?.dispose();
    audioController.current?.dispose();
    setAudioState(null);
    setP2PState(null);
    setP2PDownloads([]);
    directFileTarget.current = null;
    clearToken();
    closeSocket();
    setUser(null);
    setCommunities([]);
    setSelectedId(null);
    setCommunity(null);
    setAdminOpen(false);
  }, []);

  const loadCommunities = useCallback(async () => {
    const data = await api('/api/communities');
    setCommunities(data.communities);
    setSelectedId(current => data.communities.some(item => Number(item.id) === Number(current))
      ? current : data.communities[0]?.id ?? null);
    return data.communities;
  }, []);

  const loadSelected = useCallback(async () => {
    const selection = selectionRequest.current;
    if (!selectedId || selection?.id !== selectedId) return;
    const request = ++selection.request;
    try {
      const [details, channelData, memberData] = await Promise.all([
        api(`/api/communities/${selectedId}`),
        api(`/api/communities/${selectedId}/channels`),
        api(`/api/communities/${selectedId}/members`),
      ]);
      if (selectionRequest.current !== selection || selection.request !== request) return;
      setCommunity(details.community);
      setChannels(channelData.channels);
      setMembers(memberData.members);
    } catch (error) {
      if (selectionRequest.current === selection && selection.request === request) throw error;
    }
  }, [selectedId]);

  useEffect(() => {
    if (!getToken()) { setLoading(false); return; }
    api('/api/me').then(data => {
      setUser(data.user);
      return loadCommunities();
    }).catch(error => {
      clearToken();
      notify(error.message, 'error');
    }).finally(() => setLoading(false));
  }, [loadCommunities, notify]);

  useEffect(() => {
    if (!user) return undefined;
    const socket = getSocket();
    const ping = () => socket.emit('presence:ping');
    const blocked = () => { notify('Учётная запись заблокирована', 'error'); logout(); };
    ping();
    const timer = setInterval(ping, 15000);
    socket.on('connect', ping);
    socket.on('account:blocked', blocked);
    return () => {
      clearInterval(timer);
      socket.off('connect', ping);
      socket.off('account:blocked', blocked);
    };
  }, [logout, notify, user]);

  useEffect(() => {
    if (!user || !selectedId || adminOpen) return undefined;
    const selection = { id: selectedId, request: 0 };
    selectionRequest.current = selection;
    loadSelected().catch(error => notify(error.message, 'error'));
    const unsubscribe = subscribeCommunity(selectedId, {
      onPresence: event => setMembers(current => current.map(member => Number(member.id) === Number(event.userId)
        ? { ...member, is_online: event.online, last_seen_at: event.lastSeenAt } : member)),
      onChannels: () => loadSelected().catch(error => notify(error.message, 'error')),
      onMembers: () => loadSelected().catch(error => notify(error.message, 'error')),
      onUpdated: updated => {
        setCommunity(current => current?.id === selectedId ? { ...current, ...updated } : current);
        void loadCommunities();
      },
      onDeleted: () => loadCommunities().catch(error => notify(error.message, 'error')),
    });
    return () => {
      if (selectionRequest.current === selection) selectionRequest.current = null;
      unsubscribe();
    };
  }, [adminOpen, loadCommunities, loadSelected, notify, selectedId, user]);

  async function createCommunity(name) {
    try {
      const data = await api('/api/communities', json('POST', { name }));
      await loadCommunities();
      setSelectedId(data.community.id);
      setAdminOpen(false);
      notify('Сообщество создано', 'success');
      return true;
    } catch (error) {
      notify(error.message, 'error'); return false;
    }
  }

  async function joinCommunity(code) {
    try {
      const data = await api('/api/communities/join', json('POST', { code }));
      await loadCommunities();
      setSelectedId(data.community.id);
      setAdminOpen(false);
      notify(data.community.joined ? 'Ты вступил в сообщество' : 'Ты уже состоишь в этом сообществе', 'success');
      return true;
    } catch (error) {
      notify(error.message, 'error'); return false;
    }
  }

  async function updateDisplayName() {
    const displayName = window.prompt('Новое отображаемое имя', user.displayName)?.trim();
    if (!displayName) return;
    try {
      const data = await api('/api/me', json('PATCH', { displayName }));
      setUser(data.user);
      notify('Отображаемое имя изменено', 'success');
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  if (loading) return <div className="loading-screen">Загрузка Plexus…</div>;
  if (!user) return <><AuthScreen notify={notify} onAuthenticated={authenticated => {
    setUser(authenticated); setLoading(true);
    loadCommunities().catch(error => notify(error.message, 'error')).finally(() => setLoading(false));
  }} /><Notice notice={notice} onClose={() => setNotice(null)} /></>;

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand"><span className="brand-mark small">P</span><strong>Plexus</strong></div>
        <div className="user-menu">
          <button onClick={updateDisplayName}>{user.displayName} <small>@{user.username}</small></button>
          {user.isSystemAdmin && <button className={adminOpen ? 'active' : ''} onClick={() => setAdminOpen(value => !value)}>Администрирование</button>}
          <button onClick={logout}>Выйти</button>
        </div>
      </header>
      <div className="app-body">
        <CommunitySidebar communities={communities} selectedId={selectedId}
          onSelect={id => { setSelectedId(id); setAdminOpen(false); }} onCreate={createCommunity} onJoin={joinCommunity} />
        {adminOpen ? <AdminPanel notify={notify} onCommunitiesChanged={loadCommunities} />
          : community && community.id === selectedId ? <CommunityView key={community.id} user={user} community={community} channels={channels} members={members}
              onDirectFile={chooseDirectFile} onAudioCall={member => audioController.current?.start(member)} p2pBusy={p2pBusy}
              onReload={async () => { await Promise.all([loadCommunities(), loadSelected()]); }}
              onRemoved={async () => { setCommunity(null); await loadCommunities(); }} notify={notify} />
          : selectedId ? <main className="empty-state"><p>Загрузка сообщества…</p></main>
          : <main className="empty-state"><h2>Добро пожаловать в Plexus</h2><p>Создай сообщество или вступи по коду приглашения.</p></main>}
      </div>
      <input hidden type="file" ref={directFileInput} onChange={directFileChosen}
        onCancel={() => { directFileTarget.current = null; notify('Выбор файла отменён'); }} />
      <div className="p2p-panels">
      {audioState && <P2PAudioPanel state={audioState}
        peerName={members.find(member => Number(member.id) === Number(audioState.peerUserId))?.display_name}
        onAccept={() => audioController.current?.accept()} onEnd={() => audioController.current?.end()}
        onMute={() => audioController.current?.toggleMute()} onPlay={() => audioController.current?.resumePlayback()}
        onDismiss={() => setAudioState(null)} />}
      {(p2pState || p2pDownloads.length > 0) && <P2PFilePanel state={p2pState} downloads={p2pDownloads}
        peerName={members.find(member => Number(member.id) === Number(p2pState?.peerUserId))?.display_name}
        onAccept={() => p2pController.current?.accept()} onCancel={() => p2pController.current?.cancel()}
        onDismiss={() => setP2PState(null)}
        onDownload={id => p2pController.current?.markDownloaded(id)}
        onRemoveDownload={id => p2pController.current?.removeDownload(id).catch(error => notify(error.message, 'error'))} />}
      </div>
      <Notice notice={notice} onClose={() => setNotice(null)} />
    </div>
  );
}
