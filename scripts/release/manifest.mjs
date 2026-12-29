// Prepare signing bytes or assemble a verified envelope. No private key access.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

const [file, signatureFile, ...extra] = process.argv.slice(2);
const match = /^TurboDesk-((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-(macos|windows|linux)-(aarch64|x86_64)\.(exe|dmg|deb)$/.exec(basename(file || ''));
if (!match || extra.length) {
  throw Error('Expected TurboDesk-X.Y.Z-{macos|windows|linux}-{aarch64|x86_64}.{dmg|exe|deb} [signature.bin]');
}
const [, version, os, arch, ext] = match;
if (ext !== {macos:'dmg',windows:'exe',linux:'deb'}[os]) throw Error('Wrong installer extension');
const hash = createHash('sha256');
let size = 0;
for await (const chunk of createReadStream(file)) {
  size += chunk.length;
  if (size > 512 * 1024 * 1024) throw Error('Installer too large');
  hash.update(chunk);
}
if (!size) throw Error('Empty installer');
const payload = Buffer.from(JSON.stringify({product:'TurboDesk',target:`${os}-${arch}`,version,size,sha256:hash.digest('hex')}));
if (!signatureFile) {
  process.stdout.write(payload);
} else {
  const signature = await readFile(signatureFile);
  const raw = Buffer.from(process.env.TURBODESK_UPDATE_PUBLIC_KEY || '', 'base64');
  if (raw.length !== 32 || signature.length !== 64) throw Error('Invalid public key or signature length');
  const key = createPublicKey({format:'jwk',key:{kty:'OKP',crv:'Ed25519',x:raw.toString('base64url')}});
  if (!verify(null, payload, key, signature)) throw Error('Invalid signature');
  process.stdout.write(JSON.stringify({payload:payload.toString('base64'),signature:signature.toString('base64')}));
}
