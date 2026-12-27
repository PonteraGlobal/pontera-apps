// DEVELOPMENT ONLY. Prints the current authenticator code for a seeded demo staff account (no phone app needed).
const fs = require('fs'); const path = require('path'); const crypto = require('crypto');
const file = path.join(__dirname, '..', '.dev', 'staff.json');
if (!fs.existsSync(file)) { console.error('Run "npm run dev:seed" first.'); process.exit(1); }
const staff = JSON.parse(fs.readFileSync(file, 'utf8'));
const arg = process.argv.slice(2).find((a) => !a.startsWith('--'));
if (!arg || !staff[arg]) { console.error('Usage: npm run dev:totp -- <phone> [--watch]\nKnown: ' + Object.values(staff).map((s) => `${s.phone} (${s.role})`).join(', ')); process.exit(1); }
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function dec(s) { let bits = ''; for (const ch of s) bits += B32.indexOf(ch).toString(2).padStart(5, '0'); const out = []; for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2)); return Buffer.from(out); }
function code(secret) {
  const ctr = Buffer.alloc(8); ctr.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = crypto.createHmac('sha1', dec(secret)).update(ctr).digest(); const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}
const show = () => console.log(`${staff[arg].role} ${arg}: ${code(staff[arg].totpSecret)}  (${30 - (Math.floor(Date.now() / 1000) % 30)}s left)`);
show();
if (process.argv.includes('--watch')) setInterval(show, 5000);
