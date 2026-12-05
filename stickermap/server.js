const path = require('node:path');
const express = require('express');
const action = require('./api/action');

const app = express();
const uploads = path.resolve(process.env.UPLOADS_DIR || path.join(__dirname, 'uploads'));

app.disable('x-powered-by');
app.all('/api/action', express.json({ limit: '17mb' }), action);
for (const directory of ['css', 'js']) {
  app.use('/' + directory, express.static(path.join(__dirname, directory)));
}
app.use('/uploads', express.static(uploads, {
  setHeaders: res => res.setHeader('X-Content-Type-Options', 'nosniff')
}));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get(['/sw.js', '/manifest.json', '/icon-192.png', '/icon-512.png', '/yandex_fd28ad2e305f7b32.html'], (req, res) => {
  if (req.path === '/sw.js') res.set('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, req.path.slice(1)));
});
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status === 413 ? 413 : err.status === 400 ? 400 : 500;
  if (status === 500) console.error(err);
  res.status(status).json({ error: status === 413 ? 'Файл слишком большой' : status === 400 ? 'Некорректный запрос' : 'Внутренняя ошибка сервера' });
});

app.listen(process.env.PORT || 3000, process.env.HOST || '127.0.0.1');
