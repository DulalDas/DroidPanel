#!/bin/sh
# Test double for the php binary. `php -v` succeeds; `php -S host:port -t root` starts a tiny server.
[ "$1" = "-v" ] && { echo "PHP 8.x (fake)"; exit 0; }
exec node -e "
const http=require('http'),fs=require('fs'),path=require('path');
const a=process.argv.slice(1);const [host,port]=a[a.indexOf('-S')+1].split(':');const root=a[a.indexOf('-t')+1];
http.createServer((q,s)=>{const p=new URL(q.url,'http://x').pathname;const f=path.join(root,p==='/'?'index.php':p);
if(!fs.existsSync(f)){s.writeHead(404);s.end('php 404');return}s.end('php-ran:'+path.basename(f))}).listen(Number(port),host);
" -- "$@"
