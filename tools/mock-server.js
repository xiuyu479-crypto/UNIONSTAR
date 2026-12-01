/* 离线联调用的极简静态服务
 * 额外提供两个路由：
 *   /__seed?d=<json>&to=<page>  把 mock 库写入 localStorage 后跳到引导页
 *   /__boot?to=<page>&role=xxx  写 sessionStorage 会话后跳目标页（模拟已登录）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { DBKEY } = require('./mock-firebase');

const ROOT = path.resolve(__dirname, '..');

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json'
};

function startServer(port) {
    return new Promise(resolve => {
        const BASE = 'http://127.0.0.1:' + port;
        const srv = http.createServer((req, res) => {
            const u = new URL(req.url, 'http://x');
            const url = decodeURIComponent(u.pathname);

            if (url === '/__boot') {
                const target = u.searchParams.get('to') || 'index.html';
                const role = u.searchParams.get('role') || 'admin';
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<!doctype html><meta charset="utf-8"><body>boot
<script>
sessionStorage.setItem('tms_auth','test');
sessionStorage.setItem('tms_role','${role}');
sessionStorage.setItem('tms_username','测试管理员');
sessionStorage.setItem('tms_loginAt', String(Date.now()));
sessionStorage.setItem('tms_lastActive', String(Date.now()));
sessionStorage.setItem('tms_debug','1');
location.replace(${JSON.stringify(target)});
</script></body>`);
                return;
            }

            if (url === '/__seed') {
                const data = u.searchParams.get('d') || '{}';
                const to = u.searchParams.get('to') || 'index.html';
                res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(`<!doctype html><meta charset="utf-8"><body>seed
<script>
localStorage.setItem(${JSON.stringify(DBKEY)}, ${JSON.stringify(data)});
location.replace(${JSON.stringify(BASE + '/__boot?to=')} + encodeURIComponent(${JSON.stringify(to)}));
</script></body>`);
                return;
            }

            const p = url === '/' ? '/index.html' : url;
            const file = path.join(ROOT, p);
            if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
                res.writeHead(404); res.end('not found'); return;
            }
            res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
            fs.createReadStream(file).pipe(res);
        });
        srv.listen(port, '127.0.0.1', () => resolve(srv));
    });
}

module.exports = { startServer, MIME, ROOT };
