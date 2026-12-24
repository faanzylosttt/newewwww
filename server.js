const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const TOKEN = 'e7QWHAxnrPoTtzIWb5FPWRjCCoSGQ86DPLgmzxkqz8fF6o1JdU0yQD9AkLRg';
const PORT = 3000;

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://localhost:${PORT}`);

  // Serve HTML
  if (urlObj.pathname === '/' || urlObj.pathname === '/index.html') {
    try {
      const html = fs.readFileSync(path.join(__dirname, 'predictor.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch (e) {
      res.writeHead(500);
      res.end('Error: predictor.html tidak ada di folder ini.');
    }
    return;
  }

  // Proxy /api/* ke Sportmonks
  if (urlObj.pathname.startsWith('/api/')) {
    const sportPath = urlObj.pathname.replace('/api', '');
    const params = new URLSearchParams(urlObj.search);
    params.set('api_token', TOKEN);
    const targetUrl = `https://api.sportmonks.com/v3/football${sportPath}?${params.toString()}`;

    https.get(targetUrl, (proxyRes) => {
      let body = '';
      proxyRes.on('data', chunk => body += chunk);
      proxyRes.on('end', () => {
        res.writeHead(proxyRes.statusCode, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(body);
      });
    }).on('error', (err) => {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Proxy error: ' + err.message }));
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log('');
  console.log('⚽  Predictor siap!');
  console.log('    Buka: http://localhost:' + PORT);
  console.log('    Jangan tutup jendela ini.');
  console.log('');
  const cmd = process.platform === 'win32' ? `start http://localhost:${PORT}`
            : process.platform === 'darwin' ? `open http://localhost:${PORT}`
            : `xdg-open http://localhost:${PORT}`;
  exec(cmd, () => {});
});