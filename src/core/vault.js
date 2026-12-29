/**
 * Web Bridge v4.4 — Universal Zero-Dependency Encrypted Vault (PBKDF2-SHA256 + AES-256-GCM)
 *
 * Features:
 * - Primary engine: Native browser WebCrypto (`crypto.subtle`) on HTTPS / 127.0.0.1 / localhost.
 * - Automatic fallback: Pure-JS FIPS-197 AES-256-GCM + PBKDF2-SHA256 so unlocking & re-encrypting
 *   works seamlessly on non-HTTPS LAN / Tailscale (`http://100.x:18999/`) & MuMu (`http://10.0.2.2:18999/`)!
 * - Session-only passphrase cache (RAM only; never persisted to localStorage or disk).
 * - One-click encrypted sync of `config/vault.enc.json` to GitHub (via local backend API or direct GitHub API).
 */

const VAULT_FORMAT = "web-bridge-vault-v1";
const DEFAULT_ITERATIONS = 310000;

let _sessionVaultPass = "";
let _sessionSshPriv = "";
let _sessionSshPub = "";

const SS_KEY_PRIV = "wb_session_ssh_priv_v1";
const SS_KEY_PUB = "wb_session_ssh_pub_v1";

export function getSessionVaultPass() {
  return _sessionVaultPass;
}

export function setSessionVaultPass(pass) {
  _sessionVaultPass = String(pass || "");
}

export function clearSessionVaultPass() {
  _sessionVaultPass = "";
  clearSessionSshClientKey();
}

export function setSessionSshClientKey(privKey, pubKey = "") {
  _sessionSshPriv = String(privKey || "");
  _sessionSshPub = String(pubKey || "");
  try {
    if (_sessionSshPriv) sessionStorage.setItem(SS_KEY_PRIV, _sessionSshPriv);
    else sessionStorage.removeItem(SS_KEY_PRIV);
    if (_sessionSshPub) sessionStorage.setItem(SS_KEY_PUB, _sessionSshPub);
    else sessionStorage.removeItem(SS_KEY_PUB);
  } catch (_) {}
}

export function getSessionSshClientKey() {
  if (!_sessionSshPriv) {
    try {
      _sessionSshPriv = sessionStorage.getItem(SS_KEY_PRIV) || "";
      _sessionSshPub = sessionStorage.getItem(SS_KEY_PUB) || "";
    } catch (_) {}
  }
  return { privateKey: _sessionSshPriv, publicKey: _sessionSshPub };
}

export function clearSessionSshClientKey() {
  _sessionSshPriv = "";
  _sessionSshPub = "";
  try {
    sessionStorage.removeItem(SS_KEY_PRIV);
    sessionStorage.removeItem(SS_KEY_PUB);
  } catch (_) {}
}

function bytesToBase64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(String(b64 || "").trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function getRandomBytes(len) {
  const out = new Uint8Array(len);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < len; i++) {
    out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

function hasNativeSubtle() {
  return typeof crypto !== "undefined" && Boolean(crypto.subtle);
}

// ── Pure-JS SHA-256 / HMAC-SHA256 / PBKDF2-SHA256 (Fallback for HTTP Tailscale/MuMu) ──

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]);
const SHA256_IV = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
]);
const _shaW = new Uint32Array(64);

function sha256Compress(state, block, offset) {
  const w = _shaW;
  for (let i = 0; i < 16; i++) {
    const j = offset + (i << 2);
    w[i] = ((block[j] << 24) | (block[j + 1] << 16) | (block[j + 2] << 8) | block[j + 3]) >>> 0;
  }
  for (let i = 16; i < 64; i++) {
    const x0 = w[i - 15];
    const s0 = ((x0 >>> 7) | (x0 << 25)) ^ ((x0 >>> 18) | (x0 << 14)) ^ (x0 >>> 3);
    const x1 = w[i - 2];
    const s1 = ((x1 >>> 17) | (x1 << 15)) ^ ((x1 >>> 19) | (x1 << 13)) ^ (x1 >>> 10);
    w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
  }
  let a = state[0], b = state[1], c = state[2], d = state[3];
  let e = state[4], f = state[5], g = state[6], h = state[7];
  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (S0 + maj) >>> 0;
    h = g; g = f; f = e; e = (d + t1) >>> 0;
    d = c; c = b; b = a; a = (t1 + t2) >>> 0;
  }
  state[0] = (state[0] + a) >>> 0;
  state[1] = (state[1] + b) >>> 0;
  state[2] = (state[2] + c) >>> 0;
  state[3] = (state[3] + d) >>> 0;
  state[4] = (state[4] + e) >>> 0;
  state[5] = (state[5] + f) >>> 0;
  state[6] = (state[6] + g) >>> 0;
  state[7] = (state[7] + h) >>> 0;
}

function sha256Bytes(data) {
  const state = new Uint32Array(SHA256_IV);
  const len = data.length;
  const full = len & ~63;
  for (let off = 0; off < full; off += 64) {
    sha256Compress(state, data, off);
  }
  const rem = len - full;
  const padLen = rem < 56 ? 64 : 128;
  const tail = new Uint8Array(padLen);
  tail.set(data.subarray(full));
  tail[rem] = 0x80;
  const bitHi = Math.floor(len / 0x20000000);
  const bitLo = (len << 3) >>> 0;
  tail[padLen - 8] = (bitHi >>> 24) & 0xff;
  tail[padLen - 7] = (bitHi >>> 16) & 0xff;
  tail[padLen - 6] = (bitHi >>> 8) & 0xff;
  tail[padLen - 5] = bitHi & 0xff;
  tail[padLen - 4] = (bitLo >>> 24) & 0xff;
  tail[padLen - 3] = (bitLo >>> 16) & 0xff;
  tail[padLen - 2] = (bitLo >>> 8) & 0xff;
  tail[padLen - 1] = bitLo & 0xff;
  for (let off = 0; off < padLen; off += 64) {
    sha256Compress(state, tail, off);
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    const v = state[i];
    out[i * 4] = (v >>> 24) & 0xff;
    out[i * 4 + 1] = (v >>> 16) & 0xff;
    out[i * 4 + 2] = (v >>> 8) & 0xff;
    out[i * 4 + 3] = v & 0xff;
  }
  return out;
}

function pbkdf2Sha256Pure(passwordBytes, saltBytes, iterations) {
  // Precompute inner & outer HMAC-SHA256 states once for massive speed gain over 310k iterations!
  const key = passwordBytes.length > 64 ? sha256Bytes(passwordBytes) : passwordBytes;
  const ipad = new Uint8Array(64);
  const opad = new Uint8Array(64);
  ipad.fill(0x36);
  opad.fill(0x5c);
  for (let i = 0; i < key.length; i++) {
    ipad[i] ^= key[i];
    opad[i] ^= key[i];
  }
  const innerInit = new Uint32Array(SHA256_IV);
  sha256Compress(innerInit, ipad, 0);
  const outerInit = new Uint32Array(SHA256_IV);
  sha256Compress(outerInit, opad, 0);

  // Reusable 64-byte padded blocks for 32-byte messages (block length = 64+32 = 96 bytes = 768 bits = 0x300)
  const inBlock = new Uint8Array(64);
  inBlock[32] = 0x80;
  inBlock[62] = 0x03;
  inBlock[63] = 0x00;

  const outBlock = new Uint8Array(64);
  outBlock[32] = 0x80;
  outBlock[62] = 0x03;
  outBlock[63] = 0x00;

  // U1 = HMAC(key, salt || INT(1))
  const s1 = new Uint8Array(saltBytes.length + 4);
  s1.set(saltBytes);
  s1[saltBytes.length + 3] = 1;

  // Compute U1 using innerInit/outerInit with arbitrary-length salt
  const s1State = new Uint32Array(innerInit);
  const s1Total = 64 + s1.length;
  const s1Full = s1.length & ~63;
  for (let off = 0; off < s1Full; off += 64) {
    sha256Compress(s1State, s1, off);
  }
  const s1Rem = s1.length - s1Full;
  const s1PadLen = s1Rem < 56 ? 64 : 128;
  const s1Tail = new Uint8Array(s1PadLen);
  s1Tail.set(s1.subarray(s1Full));
  s1Tail[s1Rem] = 0x80;
  const s1BitsLo = (s1Total << 3) >>> 0;
  s1Tail[s1PadLen - 4] = (s1BitsLo >>> 24) & 0xff;
  s1Tail[s1PadLen - 3] = (s1BitsLo >>> 16) & 0xff;
  s1Tail[s1PadLen - 2] = (s1BitsLo >>> 8) & 0xff;
  s1Tail[s1PadLen - 1] = s1BitsLo & 0xff;
  for (let off = 0; off < s1PadLen; off += 64) {
    sha256Compress(s1State, s1Tail, off);
  }
  for (let i = 0; i < 8; i++) {
    const v = s1State[i];
    outBlock[i * 4] = (v >>> 24) & 0xff;
    outBlock[i * 4 + 1] = (v >>> 16) & 0xff;
    outBlock[i * 4 + 2] = (v >>> 8) & 0xff;
    outBlock[i * 4 + 3] = v & 0xff;
  }
  const st = new Uint32Array(outerInit);
  sha256Compress(st, outBlock, 0);

  const dkWords = new Uint32Array(st);
  const uWords = new Uint32Array(st);
  const iter = Number(iterations) || DEFAULT_ITERATIONS;

  for (let c = 1; c < iter; c++) {
    for (let i = 0; i < 8; i++) {
      const v = uWords[i];
      inBlock[i * 4] = (v >>> 24) & 0xff;
      inBlock[i * 4 + 1] = (v >>> 16) & 0xff;
      inBlock[i * 4 + 2] = (v >>> 8) & 0xff;
      inBlock[i * 4 + 3] = v & 0xff;
    }
    st.set(innerInit);
    sha256Compress(st, inBlock, 0);
    for (let i = 0; i < 8; i++) {
      const v = st[i];
      outBlock[i * 4] = (v >>> 24) & 0xff;
      outBlock[i * 4 + 1] = (v >>> 16) & 0xff;
      outBlock[i * 4 + 2] = (v >>> 8) & 0xff;
      outBlock[i * 4 + 3] = v & 0xff;
    }
    st.set(outerInit);
    sha256Compress(st, outBlock, 0);
    for (let i = 0; i < 8; i++) {
      uWords[i] = st[i];
      dkWords[i] ^= st[i];
    }
  }

  const dk = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    const v = dkWords[i];
    dk[i * 4] = (v >>> 24) & 0xff;
    dk[i * 4 + 1] = (v >>> 16) & 0xff;
    dk[i * 4 + 2] = (v >>> 8) & 0xff;
    dk[i * 4 + 3] = v & 0xff;
  }
  return dk;
}

// ── Pure-JS FIPS-197 AES-256 + NIST SP 800-38D GCM ──────────────────────────

const AES_SBOX = new Uint8Array([
  0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,
  0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,
  0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,
  0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,
  0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,
  0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,
  0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,
  0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,
  0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,
  0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,
  0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,
  0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,
  0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,
  0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,
  0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,
  0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16
]);
const AES_RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];

function aes256ExpandKey(key) {
  const rk = new Uint8Array(240);
  rk.set(key);
  let i = 32;
  let rconIdx = 0;
  while (i < 240) {
    let t0 = rk[i - 4], t1 = rk[i - 3], t2 = rk[i - 2], t3 = rk[i - 1];
    if (i % 32 === 0) {
      const tmp = t0;
      t0 = AES_SBOX[t1] ^ AES_RCON[rconIdx++];
      t1 = AES_SBOX[t2];
      t2 = AES_SBOX[t3];
      t3 = AES_SBOX[tmp];
    } else if (i % 32 === 16) {
      t0 = AES_SBOX[t0];
      t1 = AES_SBOX[t1];
      t2 = AES_SBOX[t2];
      t3 = AES_SBOX[t3];
    }
    rk[i] = rk[i - 32] ^ t0;
    rk[i + 1] = rk[i - 31] ^ t1;
    rk[i + 2] = rk[i - 30] ^ t2;
    rk[i + 3] = rk[i - 29] ^ t3;
    i += 4;
  }
  return rk;
}

function xtime(a) {
  return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 0xff;
}

function aes256EncryptBlock(rk, input) {
  const s = new Uint8Array(16);
  for (let i = 0; i < 16; i++) s[i] = input[i] ^ rk[i];
  for (let r = 1; r <= 14; r++) {
    // SubBytes
    for (let i = 0; i < 16; i++) s[i] = AES_SBOX[s[i]];
    // ShiftRows
    let t = s[1]; s[1] = s[5]; s[5] = s[9]; s[9] = s[13]; s[13] = t;
    t = s[2]; s[2] = s[10]; s[10] = t; t = s[6]; s[6] = s[14]; s[14] = t;
    t = s[15]; s[15] = s[11]; s[11] = s[7]; s[7] = s[3]; s[3] = t;
    // MixColumns (except final round)
    if (r < 14) {
      for (let c = 0; c < 16; c += 4) {
        const a0 = s[c], a1 = s[c + 1], a2 = s[c + 2], a3 = s[c + 3];
        const xr = a0 ^ a1 ^ a2 ^ a3;
        s[c] = a0 ^ xr ^ xtime(a0 ^ a1);
        s[c + 1] = a1 ^ xr ^ xtime(a1 ^ a2);
        s[c + 2] = a2 ^ xr ^ xtime(a2 ^ a3);
        s[c + 3] = a3 ^ xr ^ xtime(a3 ^ a0);
      }
    }
    // AddRoundKey
    const off = r * 16;
    for (let i = 0; i < 16; i++) s[i] ^= rk[off + i];
  }
  return s;
}

function gcmMulBlock(x, y) {
  const z = new Uint8Array(16);
  const v = new Uint8Array(y);
  for (let i = 0; i < 16; i++) {
    const xb = x[i];
    for (let bit = 7; bit >= 0; bit--) {
      if ((xb >>> bit) & 1) {
        for (let k = 0; k < 16; k++) z[k] ^= v[k];
      }
      const lsb = v[15] & 1;
      for (let k = 15; k > 0; k--) {
        v[k] = (v[k] >>> 1) | ((v[k - 1] & 1) << 7);
      }
      v[0] = v[0] >>> 1;
      if (lsb) v[0] ^= 0xe1;
    }
  }
  return z;
}

function gcmGhash(h, ct) {
  let y = new Uint8Array(16);
  for (let off = 0; off < ct.length; off += 16) {
    const blk = new Uint8Array(16);
    const end = Math.min(off + 16, ct.length);
    blk.set(ct.subarray(off, end));
    for (let i = 0; i < 16; i++) y[i] ^= blk[i];
    y = gcmMulBlock(y, h);
  }
  // Length block: 64-bit AAD bitlen (0) || 64-bit C bitlen
  const lenBlk = new Uint8Array(16);
  const bitHi = Math.floor(ct.length / 0x20000000);
  const bitLo = (ct.length << 3) >>> 0;
  lenBlk[8] = (bitHi >>> 24) & 0xff;
  lenBlk[9] = (bitHi >>> 16) & 0xff;
  lenBlk[10] = (bitHi >>> 8) & 0xff;
  lenBlk[11] = bitHi & 0xff;
  lenBlk[12] = (bitLo >>> 24) & 0xff;
  lenBlk[13] = (bitLo >>> 16) & 0xff;
  lenBlk[14] = (bitLo >>> 8) & 0xff;
  lenBlk[15] = bitLo & 0xff;
  for (let i = 0; i < 16; i++) y[i] ^= lenBlk[i];
  return gcmMulBlock(y, h);
}

function gcmCtrCrypt(rk, iv12, input) {
  const out = new Uint8Array(input.length);
  const ctr = new Uint8Array(16);
  ctr.set(iv12, 0);
  let counter = 2; // J0 has counter=1; GCTR starts at inc32(J0)=2
  for (let off = 0; off < input.length; off += 16) {
    ctr[12] = (counter >>> 24) & 0xff;
    ctr[13] = (counter >>> 16) & 0xff;
    ctr[14] = (counter >>> 8) & 0xff;
    ctr[15] = counter & 0xff;
    const ks = aes256EncryptBlock(rk, ctr);
    const end = Math.min(off + 16, input.length);
    for (let i = off; i < end; i++) {
      out[i] = input[i] ^ ks[i - off];
    }
    counter = (counter + 1) >>> 0;
  }
  return out;
}

function aes256GcmEncryptPure(key32, iv12, plainBytes) {
  const rk = aes256ExpandKey(key32);
  const h = aes256EncryptBlock(rk, new Uint8Array(16));
  const j0 = new Uint8Array(16);
  j0.set(iv12, 0);
  j0[15] = 1;
  const s0 = aes256EncryptBlock(rk, j0);
  const ct = gcmCtrCrypt(rk, iv12, plainBytes);
  const gh = gcmGhash(h, ct);
  const out = new Uint8Array(ct.length + 16);
  out.set(ct, 0);
  for (let i = 0; i < 16; i++) out[ct.length + i] = gh[i] ^ s0[i];
  return out;
}

function aes256GcmDecryptPure(key32, iv12, ctWithTag) {
  if (ctWithTag.length < 16) throw new Error("Invalid ciphertext");
  const rk = aes256ExpandKey(key32);
  const h = aes256EncryptBlock(rk, new Uint8Array(16));
  const j0 = new Uint8Array(16);
  j0.set(iv12, 0);
  j0[15] = 1;
  const s0 = aes256EncryptBlock(rk, j0);
  const ctLen = ctWithTag.length - 16;
  const ct = ctWithTag.subarray(0, ctLen);
  const expectedTag = ctWithTag.subarray(ctLen);
  const gh = gcmGhash(h, ct);
  let diff = 0;
  for (let i = 0; i < 16; i++) {
    diff |= (gh[i] ^ s0[i]) ^ expectedTag[i];
  }
  if (diff !== 0) {
    throw new Error("GCM authentication tag mismatch");
  }
  return gcmCtrCrypt(rk, iv12, ct);
}

// ── Native WebCrypto + Automatic Pure-JS Dispatch ───────────────────────────

async function deriveAesKeyNative(passphrase, saltBytes, iterations, usages) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(String(passphrase)), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: saltBytes,
      iterations: Number(iterations) || DEFAULT_ITERATIONS,
      hash: "SHA-256"
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    usages
  );
}

/**
 * Encrypt a JSON-serializable payload with a user passphrase -> `vault.enc.json` object.
 * Works on HTTPS, 127.0.0.1, AND non-HTTPS Tailscale/MuMu origins seamlessly!
 */
export async function encryptVaultPayload(
  payloadObj,
  passphrase,
  { hint = "", iterations = DEFAULT_ITERATIONS, forcePureJs = false } = {}
) {
  const pass = String(passphrase || "");
  if (pass.length < 4) {
    throw new Error("主口令长度至少 4 位");
  }
  const salt = getRandomBytes(16);
  const iv = getRandomBytes(12);
  const plainBytes = new TextEncoder().encode(JSON.stringify(payloadObj));

  let cipherBytes;
  if (!forcePureJs && hasNativeSubtle()) {
    const key = await deriveAesKeyNative(pass, salt, iterations, ["encrypt"]);
    const cipherBuf = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plainBytes);
    cipherBytes = new Uint8Array(cipherBuf);
  } else {
    const passBytes = new TextEncoder().encode(pass);
    const dk = pbkdf2Sha256Pure(passBytes, salt, iterations);
    cipherBytes = aes256GcmEncryptPure(dk, iv, plainBytes);
  }

  return {
    format: VAULT_FORMAT,
    kdf: "PBKDF2-SHA256",
    iterations,
    cipher: "AES-256-GCM",
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(cipherBytes),
    updatedAt: new Date().toISOString(),
    hint: hint || "WebOS 点火凭据密文保险箱"
  };
}

/**
 * Decrypt a `vault.enc.json` object with a user passphrase -> original payload object.
 */
export async function decryptVaultPayload(vaultObj, passphrase, { forcePureJs = false } = {}) {
  if (!vaultObj || vaultObj.format !== VAULT_FORMAT || !vaultObj.salt || !vaultObj.iv || !vaultObj.ciphertext) {
    throw new Error("无效的密文保险箱格式");
  }
  const pass = String(passphrase || "");
  if (!pass) {
    throw new Error("请输入解锁口令");
  }
  const salt = base64ToBytes(vaultObj.salt);
  const iv = base64ToBytes(vaultObj.iv);
  const ct = base64ToBytes(vaultObj.ciphertext);
  const iters = Number(vaultObj.iterations) || DEFAULT_ITERATIONS;

  try {
    let plainBytes;
    if (!forcePureJs && hasNativeSubtle()) {
      const key = await deriveAesKeyNative(pass, salt, iters, ["decrypt"]);
      const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
      plainBytes = new Uint8Array(plainBuf);
    } else {
      const passBytes = new TextEncoder().encode(pass);
      const dk = pbkdf2Sha256Pure(passBytes, salt, iters);
      plainBytes = aes256GcmDecryptPure(dk, iv, ct);
    }
    const text = new TextDecoder("utf-8").decode(plainBytes);
    return JSON.parse(text);
  } catch (_) {
    throw new Error("口令错误或密文已损坏，解密失败");
  }
}

/**
 * Extract sensitive & reusable profile fields from store state to pack into `vault.enc.json`.
 */
export function buildVaultDataFromState(state, { includeGithubToken = true, githubToken, githubRepo, githubBranch } = {}) {
  const dp = state.deployProfile || {};
  const ic = state.ignitionConfig || {};
  const effGhToken = includeGithubToken
    ? String(githubToken !== undefined ? githubToken : dp.githubToken || "").trim()
    : "";
  const effGhRepo = String(githubRepo !== undefined ? githubRepo : dp.githubRepo || "silencestarry1-svg/web-bridge").trim();
  const effGhBranch = String(githubBranch !== undefined ? githubBranch : dp.githubBranch || "main").trim() || "main";

  return {
    v: 2,
    deployProfile: {
      tsAuthKey: dp.tsAuthKey || "",
      tsHostname: dp.tsHostname || "",
      tsAcceptRoutes: Boolean(dp.tsAcceptRoutes),
      sshPubKeys: dp.sshPubKeys || "",
      sshConfig: dp.sshConfig || "",
      sshClientPrivateKey: getSessionSshClientKey().privateKey || "",
      sshClientPublicKey: getSessionSshClientKey().publicKey || dp.sshClientPublicKey || "",
      defaultShell: dp.defaultShell || "powershell.exe",
      quteStartUrl: dp.quteStartUrl || "http://127.0.0.1:18999/",
      gitName: dp.gitName || "",
      gitEmail: dp.gitEmail || "",
      pipPackages: dp.pipPackages || "",
      envVars: dp.envVars || "",
      postScript: dp.postScript || "",
      githubToken: effGhToken,
      githubRepo: effGhRepo,
      githubBranch: effGhBranch,
      mcloudCookie: dp.mcloudCookie || "",
      mcloudParentDirId: dp.mcloudParentDirId || "/",
      frpServerAddr: dp.frpServerAddr || "20.89.120.152",
      frpServerPort: Number(dp.frpServerPort) || 7000,
      frpToken: dp.frpToken || ""
    },
    ignitionConfig: {
      enableKernel: ic.enableKernel !== false,
      enableTailscale: Boolean(ic.enableTailscale),
      tailscaleMode: ic.tailscaleMode || "userspace",
      enableSshd: ic.enableSshd !== false,
      enableReverseTunnel: Boolean(ic.enableReverseTunnel),
      enableSoftware: ic.enableSoftware !== false,
      enableWebos: ic.enableWebos !== false,
      exposeTailscaleServe: Boolean(ic.exposeTailscaleServe),
      runSandboxCheck: Boolean(ic.runSandboxCheck)
    },
    selectedSoftwareIds: Array.isArray(state.selectedSoftwareIds)
      ? state.selectedSoftwareIds
      : ["wezterm", "neovim"],
    softwareInstallMode: state.softwareInstallMode || "scoop",
    softwareConcurrency: Number(state.softwareConcurrency) || 4,
    softwareMirror: state.softwareMirror ?? "https://gh-proxy.com/",
    softwareAutoLaunch: state.softwareAutoLaunch !== false,
    customSoftware: Array.isArray(state.customSoftware) ? state.customSoftware : [],
    softwareOverrides: state.softwareOverrides && typeof state.softwareOverrides === "object" ? state.softwareOverrides : {},
    hiddenSoftwareIds: Array.isArray(state.hiddenSoftwareIds) ? state.hiddenSoftwareIds : []
  };
}

/**
 * Push encrypted `vault.enc.json` directly from browser via GitHub Contents API (Stage 0 fallback when :18999 is offline).
 */
export async function syncVaultDirectlyToGithubApi({
  vaultObj,
  githubToken,
  repo = "silencestarry1-svg/web-bridge",
  branch = "main",
  commitMessage = "vault: sync encrypted config/vault.enc.json"
}) {
  if (!vaultObj || vaultObj.format !== VAULT_FORMAT) {
    throw new Error("无效的密文对象");
  }
  const token = String(githubToken || "").trim();
  if (!token) {
    throw new Error("请填写 GitHub Token (Fine-grained PAT，需 Contents 写权限)");
  }
  const cleanRepo = String(repo || "silencestarry1-svg/web-bridge").trim().replace(/^\/+|\/+$/g, "");
  const cleanBranch = String(branch || "main").trim() || "main";
  const relPath = "config/vault.enc.json";
  const apiUrl = `https://api.github.com/repos/${cleanRepo}/contents/${relPath}`;
  const headers = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };

  let existingSha = "";
  const getRes = await fetch(`${apiUrl}?ref=${encodeURIComponent(cleanBranch)}`, { headers });
  if (getRes.ok) {
    const meta = await getRes.json();
    existingSha = meta && meta.sha ? String(meta.sha) : "";
  } else if (getRes.status !== 404) {
    const err = await getRes.json().catch(() => ({}));
    throw new Error(`读取 GitHub 文件信息失败 (${getRes.status}): ${err.message || getRes.statusText}`);
  }

  const formatted = JSON.stringify(vaultObj, null, 2) + "\n";
  const contentB64 = bytesToBase64(new TextEncoder().encode(formatted));
  const putBody = {
    message: commitMessage,
    content: contentB64,
    branch: cleanBranch
  };
  if (existingSha) putBody.sha = existingSha;

  const putRes = await fetch(apiUrl, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(putBody)
  });
  const data = await putRes.json().catch(() => ({}));
  if (!putRes.ok) {
    throw new Error(`GitHub 推送失败 (${putRes.status}): ${data.message || putRes.statusText}`);
  }
  return {
    ok: true,
    method: "browser-github-api",
    repo: cleanRepo,
    branch: cleanBranch,
    path: relPath,
    commitSha: (data.commit && data.commit.sha) || "",
    htmlUrl: (data.commit && data.commit.html_url) || `https://github.com/${cleanRepo}/blob/${cleanBranch}/${relPath}`,
    message: "已加密并直推 config/vault.enc.json 到 GitHub"
  };
}
