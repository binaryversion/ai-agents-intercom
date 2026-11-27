// Stand-in for the GitHub API used by the e2e stack: token gh-<login> is <login>.
import http from 'node:http';

const USERS = { 'gh-ana': 'ana', 'gh-bob': 'bob' };

http.createServer((req, res) => {
  const token = (req.headers.authorization ?? '').replace(/^(Bearer|token) /i, '');
  const login = USERS[token];
  const path = new URL(req.url ?? '/', 'http://x').pathname;
  const json = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  if (path === '/user') return login ? json(200, { login }) : json(401, { message: 'Bad credentials' });
  json(404, { message: 'Not Found' });
}).listen(8080, () => console.log('fake github on :8080'));
