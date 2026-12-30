const fs = require('fs');
const html = fs.readFileSync('index.html', 'utf8');
const match = html.match(/<script>([\s\S]*)<\/script>/);
if (!match) {
  console.error('Missing portal script in index.html');
  process.exit(1);
}
fs.writeFileSync('/tmp/portal-index-check.js', match[1]);
