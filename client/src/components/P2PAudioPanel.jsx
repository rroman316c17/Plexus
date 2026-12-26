const STAGES = {
  microphone: 'Подключение микрофона', waiting: 'Ожидание ответа', incoming: 'Входящий аудиовызов',
  connecting: 'Установка соединения', active: 'Аудиозвонок', ended: 'Вызов завершён', error: 'Ошибка вызова',
};

function duration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const parts = [Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, '0'));
  return hours ? [hours, ...parts].join(':') : parts.join(':');
}

export default function P2PAudioPanel({ state, peerName, onAccept, onEnd, onMute, onPlay, onDismiss }) {
  const terminal = ['ended', 'error'].includes(state.stage);
  return (
    <aside className="panel p2p-file-panel" aria-label="Индивидуальный аудиозвонок">
      <h3>{STAGES[state.stage]}</h3>
      <p>{state.peerName || peerName || 'Пользователь'} (ID {state.peerUserId})</p>
      {(state.stage === 'active' || state.seconds > 0) && <p>Длительность: {duration(state.seconds)}</p>}
      {state.message && <p role="status">{state.message}</p>}
      {state.playbackBlocked && !terminal && <p role="status">Браузер заблокировал автоматическое воспроизведение звука.</p>}
      <div className="actions">
        {state.stage === 'incoming' && <button className="primary" onClick={onAccept}>Принять</button>}
        {state.stage === 'active' && <button aria-pressed={state.muted} onClick={onMute}>
          {state.muted ? 'Включить микрофон' : 'Выключить микрофон'}
        </button>}
        {state.playbackBlocked && !terminal && <button onClick={onPlay}>Включить звук собеседника</button>}
        {!terminal && <button className="danger" onClick={onEnd}>{state.stage === 'incoming' ? 'Отклонить' : 'Завершить вызов'}</button>}
        {terminal && <button onClick={onDismiss}>Закрыть</button>}
      </div>
    </aside>
  );
}
