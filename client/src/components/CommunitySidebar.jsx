import { useState } from 'react';

export default function CommunitySidebar({ communities, selectedId, onSelect, onCreate, onJoin }) {
  const [name, setName] = useState('');
  const [code, setCode] = useState('');

  return (
    <aside className="sidebar">
      <h2>Сообщества</h2>
      <nav className="community-list">
        {communities.map(community => (
          <button key={community.id} className={Number(selectedId) === Number(community.id) ? 'active' : ''}
            onClick={() => onSelect(community.id)}>
            <span className="community-letter">{community.name.trim().charAt(0).toUpperCase()}</span>
            <span>{community.name}</span>
          </button>
        ))}
        {!communities.length && <p className="muted">Ты пока не состоишь в сообществах.</p>}
      </nav>
      <form className="compact-form" onSubmit={event => {
        event.preventDefault();
        if (name.trim()) onCreate(name.trim()).then(ok => ok && setName(''));
      }}>
        <label>Новое сообщество<input value={name} maxLength={64} onChange={event => setName(event.target.value)} /></label>
        <button className="secondary">Создать</button>
      </form>
      <form className="compact-form" onSubmit={event => {
        event.preventDefault();
        if (code.trim()) onJoin(code.trim()).then(ok => ok && setCode(''));
      }}>
        <label>Код приглашения<input value={code} onChange={event => setCode(event.target.value)} /></label>
        <button className="secondary">Вступить</button>
      </form>
    </aside>
  );
}
