// Photos (learners, teachers, staff, board) kept apart from the school's data, one record each, private to the school.
const express = require('express');
const ID = /^\d+-\d+-\d+$/;
module.exports = ({ auth, wrap, getStore }) => {
  const router = express.Router();
  router.post('/photos', auth, wrap(async (req, res) => {
    const list = req.body && req.body.photos;
    const ok = p => p && ID.test(p.id) && typeof p.data === 'string' && p.data.startsWith('data:image/') && p.data.length <= 700000;
    if (!Array.isArray(list) || !list.length || list.length > 500 || !list.every(ok)) return res.status(400).json({ error: 'Invalid photos' });
    const s = await getStore();
    for (const p of list) await s.putPhoto(req.user.tenant || 'default', p.id, p.data);
    res.json({ saved: list.length });
  }));
  router.get('/photos/:id', auth, wrap(async (req, res) => {
    const data = ID.test(req.params.id) && await (await getStore()).getPhoto(req.user.tenant || 'default', req.params.id);
    if (!data) return res.status(404).json({ error: 'Photo not found' });
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.json({ data });
  }));
  return router;
};
