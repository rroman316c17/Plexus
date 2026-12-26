export default function Notice({ notice, onClose }) {
  if (!notice) return null;
  return (
    <div className={`notice notice--${notice.kind || 'info'}`} role="status">
      <span>{notice.text}</span>
      <button type="button" onClick={onClose} aria-label="Закрыть">×</button>
    </div>
  );
}
