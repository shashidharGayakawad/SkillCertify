const { randomBytes, randomInt } = require('node:crypto');

// 32 symbols, no 0/1/I/O so ids are easy to read out loud. 12 symbols = 60 bits of randomness.
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

const CERTIFICATE_ID_RE = /^SC-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;
const VERIFICATION_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 random bytes, base64url

// Human-readable id, e.g. SC-7K3M-9QXA-2F8D. Public-facing label only; NOT a secret.
function generateCertificateId() {
  const chars = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `SC-${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8)}`;
}

// Secret used for public verification: 256 bits from the OS CSPRNG, never sequential or derivable.
const generateVerificationToken = () => randomBytes(32).toString('base64url');

module.exports = { generateCertificateId, generateVerificationToken, CERTIFICATE_ID_RE, VERIFICATION_TOKEN_RE };
