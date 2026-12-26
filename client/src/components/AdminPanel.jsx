import { useCallback, useEffect, useState } from 'react';
import { api, json } from '../lib/api.js';

export default function AdminPanel({ notify, onCommunitiesChanged }) {
  const [users, setUsers] = useState([]);
  const [communities, setCommunities] = useState([]);

  const load = useCallback(async () => {
    try {
      const [userData, communityData] = await Promise.all([
        api('/api/admin/users'), api('/api/admin/communities'),
      ]);
      setUsers(userData.users);
      setCommunities(communityData.communities);
    } catch (error) {
      notify(error.message, 'error');
    }
  }, [notify]);

  useEffect(() => { void load(); }, [load]);

  async function block(user, blocked) {
    try {
      await api(`/api/admin/users/${user.id}/block`, json('PATCH', { blocked }));
      notify(blocked ? 'Учётная запись заблокирована' : 'Учётная запись разблокирована', 'success');
      await load();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  async function removeCommunity(community) {
    if (!window.confirm(`Системно удалить сообщество «${community.name}»?`)) return;
    try {
      await api(`/api/admin/communities/${community.id}`, { method: 'DELETE' });
      notify('Сообщество удалено', 'success');
      await load();
      await onCommunitiesChanged();
    } catch (error) {
      notify(error.message, 'error');
    }
  }

  return (
    <section className="workspace">
      <header className="community-header"><div><p className="eyebrow">Система</p><h2>Администрирование</h2></div></header>
      <div className="columns">
        <article className="panel"><h3>Учётные записи</h3>
          <div className="member-list">{users.map(user => <div className="member-row" key={user.id}>
            <span><strong>{user.display_name}</strong><small>@{user.username}{user.is_system_admin ? ' · системный администратор' : ''}</small></span>
            <button className={user.is_blocked ? '' : 'danger'} onClick={() => block(user, !user.is_blocked)}>
              {user.is_blocked ? 'Разблокировать' : 'Заблокировать'}
            </button>
          </div>)}</div>
        </article>
        <article className="panel"><h3>Все сообщества</h3>
          <div className="member-list">{communities.map(community => <div className="member-row" key={community.id}>
            <span><strong>{community.name}</strong><small>Владелец: @{community.owner_username} · участников: {community.members_count}</small></span>
            <button className="danger" onClick={() => removeCommunity(community)}>Удалить</button>
          </div>)}</div>
        </article>
      </div>
    </section>
  );
}
