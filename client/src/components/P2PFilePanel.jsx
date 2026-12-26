const STAGES = {
  waiting: 'Ожидание ответа', incoming: 'Входящее предложение', choosing: 'Выбор места сохранения',
  connecting: 'Установка прямого соединения', transferring: 'Передача файла',
  finishing: 'Подтверждение завершения', completed: 'Передача завершена',
  cancelled: 'Передача отменена', error: 'Ошибка передачи',
};
const formatBytes = n => new Intl.NumberFormat('ru-RU').format(n) + ' байт';

export default function P2PFilePanel({ state, peerName, onAccept, onCancel, onDismiss, downloads, onDownload, onRemoveDownload }) {
  const { direction, peerUserId, file, stage, bytes, message } = state ?? {};
  const terminal = ['completed', 'cancelled', 'error'].includes(stage);
  const percent = file?.size ? Math.floor(bytes / file.size * 100) : stage === 'completed' || stage === 'finishing' ? 100 : 0;
  return (
    <aside className="panel p2p-file-panel" aria-label="Прямая передача файла">
      {state && <>
      <h3>{STAGES[stage]}</h3>
      <p>{direction === 'incoming' ? 'Отправитель' : 'Получатель'}: {state.peerName || peerName || 'Пользователь'} (ID {peerUserId})</p>
      <strong className="p2p-file-name">{file.name}</strong>
      <p className="muted">{formatBytes(file.size)}</p>
      {!['waiting', 'incoming', 'choosing'].includes(stage) &&
        <><progress max={100} value={percent} aria-label="Прогресс передачи файла" />
          <p>{formatBytes(bytes)} / {formatBytes(file.size)} · {percent}%</p></>}
      {message && <p role="status">{message}</p>}
      <div className="actions">
        {stage === 'incoming' && <button className="primary" onClick={onAccept}>Принять</button>}
        {!terminal && <button onClick={onCancel}>{stage === 'incoming' ? 'Отклонить' : 'Отменить'}</button>}
        {terminal && <button onClick={onDismiss}>Закрыть</button>}
      </div>
      </>}
      {downloads.map(item => (
        <section key={item.id} className="p2p-download">
          <strong className="p2p-file-name">{item.name}</strong>
          <p className="muted">{formatBytes(item.size)} · Проверено SHA-256</p>
          <div className="actions">
            {!item.removing && <a className="p2p-download-link" href={item.url} download={item.name}
              onClick={() => onDownload(item.id)}>Скачать файл</a>}
            <button disabled={item.removing} onClick={() => {
              if (!item.started || window.confirm('Скачивание уже завершено? Удаление временной копии может прервать загрузку.')) onRemoveDownload(item.id);
            }}>Удалить временную копию</button>
          </div>
        </section>
      ))}
    </aside>
  );
}
