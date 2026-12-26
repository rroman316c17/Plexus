function notFound(_req, res) {
  res.status(404).json({ error: 'Маршрут не найден' });
}

function handleError(error, _req, res, _next) {
  console.error('[request]', error?.message ?? error);
  if (!res.headersSent) res.status(500).json({ error: 'Внутренняя ошибка сервера' });
}

module.exports = { handleError, notFound };
