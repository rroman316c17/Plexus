import { useState } from 'react';
import { api, json } from '../lib/api.js';
import ChatView from './ChatView.jsx';

const ROLE_LABELS = { user: 'Участник', moderator: 'Модератор', admin: 'Администратор' };

export default function CommunityView({ user, community, channels, members, onReload, onRemoved, notify, onDirectFile, onAudioCall, p2pBusy }) {
  const [channelName, setChannelName] = useState('');
  const [invite, setInvite] = useState('');
  const [selectedChannelId, setSelectedChannelId] = useState(null);
  const selectedChannel = channels.find(channel => channel.id === selectedChannelId) ?? channels[0];
  const canModerate = community.role === 'moderator' || community.role === 'admin';
  const canAdmin = community.role === 'admin';

  async function action(work, success) {
    try {
      await work();
      if (success) notify(success, 'success');
      await onReload();
      return true;
    } catch (error) {
      notify(error.message, 'error');
      return false;
    }
  }

  async function createChannel(event) {
    event.preventDefault();
    if (!channelName.trim()) return;
    const ok = await action(
      () => api(`/api/communities/${community.id}/channels`, json('POST', { name: channelName.trim() })),
      'Канал создан'
    );
    if (ok) setChannelName('');
  }

  async function renameCommunity() {
    const name = window.prompt('Новое название сообщества', community.name)?.trim();
    if (name) await action(() => api(`/api/communities/${community.id}`, json('PATCH', { name })), 'Название изменено');
  }

  async function removeCommunity() {
    if (!window.confirm(`Удалить сообщество «${community.name}» вместе с каналами?`)) return;
    try {
      await api(`/api/communities/${community.id}`, { method: 'DELETE' });
      notify('Сообщество удалено', 'success');
      onRemoved();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  async function leaveCommunity() {
    if (!window.confirm(`Выйти из сообщества «${community.name}»?`)) return;
    try {
      await api(`/api/communities/${community.id}/leave`, { method: 'POST' });
      notify('Ты вышел из сообщества', 'success');
      onRemoved();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  async function generateInvite() {
    try {
      const result = await api(`/api/communities/${community.id}/invite`, { method: 'POST' });
      setInvite(result.code);
      notify('Новый код создан. Предыдущий код отозван.', 'success');
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  return (
    <section className="workspace community-workspace">
      <header className="community-header">
        <div><p className="eyebrow">Сообщество</p><h2>{community.name}</h2></div>
        <div className="actions">
          {canAdmin && <button onClick={renameCommunity}>Переименовать</button>}
          {!community.owner && <button onClick={leaveCommunity}>Выйти</button>}
          {community.owner && <button className="danger" onClick={removeCommunity}>Удалить</button>}
        </div>
      </header>

      {canAdmin && (
        <article className="panel invite-panel">
          <div><h3>Приглашение</h3><p className="muted">Код даёт доступ любому зарегистрированному пользователю.</p></div>
          <div className="actions">
            <button onClick={generateInvite}>Создать новый код</button>
            <button onClick={() => action(() => api(`/api/communities/${community.id}/invite`, { method: 'DELETE' }), 'Код отозван').then(() => setInvite(''))}>Отозвать</button>
          </div>
          {invite && <output className="invite-code">{invite}</output>}
        </article>
      )}

      <div className="columns community-columns">
        <div className="community-details">
        <article className="panel">
          <h3>Текстовые каналы</h3>
          <div className="channel-list">
            {channels.map(channel => (
              <div className={`channel-row ${selectedChannel?.id === channel.id ? 'active' : ''}`} key={channel.id}>
                <button type="button" className="channel-select" aria-pressed={selectedChannel?.id === channel.id}
                  onClick={() => setSelectedChannelId(channel.id)}># {channel.name}</button>
                {canModerate && <span className="row-actions">
                  <button onClick={() => {
                    const name = window.prompt('Новое название канала', channel.name)?.trim();
                    if (name) action(() => api(`/api/communities/${community.id}/channels/${channel.id}`, json('PATCH', { name })), 'Канал переименован');
                  }}>Изменить</button>
                  <button className="danger" onClick={() => {
                    if (window.confirm(`Удалить канал «${channel.name}»?`)) action(
                      () => api(`/api/communities/${community.id}/channels/${channel.id}`, { method: 'DELETE' }), 'Канал удалён');
                  }}>Удалить</button>
                </span>}
              </div>
            ))}
            {!channels.length && <p className="muted">Каналы ещё не созданы.</p>}
          </div>
          {canModerate && <form className="inline-form" onSubmit={createChannel}>
            <input placeholder="Название канала" maxLength={64} value={channelName} onChange={event => setChannelName(event.target.value)} />
            <button className="primary">Создать</button>
          </form>}
        </article>

        <article className="panel">
          <h3>Участники · {members.length}</h3>
          <div className="member-list">
            {members.map(member => (
              <div className="member-row" key={member.id}>
                <span className={`presence ${member.is_online ? 'online' : ''}`} aria-label={member.is_online ? 'в сети' : 'не в сети'} />
                <span><strong>{member.display_name}</strong><small>@{member.username}</small></span>
                {canAdmin && !member.owner ? (
                  <select value={member.role} onChange={event => action(
                    () => api(`/api/communities/${community.id}/members/${member.id}`, json('PATCH', { role: event.target.value })),
                    'Роль изменена'
                  )}>
                    <option value="user">Участник</option><option value="moderator">Модератор</option>
                  </select>
                ) : <span className="role">{ROLE_LABELS[member.role]}</span>}
                {member.is_online && Number(member.id) !== Number(user.id) &&
                  <div className="p2p-member-actions">
                    <button disabled={p2pBusy} onClick={() => onDirectFile(member)}>Передать файл напрямую</button>
                    <button disabled={p2pBusy} onClick={() => onAudioCall(member)}>Позвонить</button>
                  </div>}
              </div>
            ))}
          </div>
        </article>
        </div>
        {selectedChannel ? <ChatView key={`${community.id}:${selectedChannel.id}`} communityId={community.id}
          channel={selectedChannel} user={user} role={community.role} />
          : <article className="panel"><h3>Чат</h3><p className="muted">Создай текстовый канал, чтобы начать общение.</p></article>}
      </div>
    </section>
  );
}
