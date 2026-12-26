module.exports = function requireSystemAdmin(req, res, next) {
  return req.user?.is_system_admin
    ? next()
    : res.status(403).json({ error: 'Требуются права системного администратора' });
};
