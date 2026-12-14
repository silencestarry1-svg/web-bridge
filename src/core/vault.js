/**
 * Web Bridge v4.3 — Zero-Dependency WebCrypto Encrypted Vault (PBKDF2-SHA256 + AES-256-GCM)
 *
 * Allows storing an encrypted `config/vault.enc.json` (ciphertext only, zero passphrase in repo)
 * so new sandboxes can unlock Tailscale AuthKey, SSH keys, and Ignition Blueprint with 1 passphrase.
 */

const VAULT_FORMAT = "web-bridge-vault-v1";
const DEFAULT_ITERATIONS = 310000;

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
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

function getSubtle() {
  if (typeof crypto === "undefined" || !crypto.subtle) {
    throw new Error("当前页面非安全上下文（需通过 HTTPS 或 http://127.0.0.1 访问才能使用浏览器 WebCrypto 加解密）");
  }
  return crypto.subtle;
}

async function deriveAesKey(passphrase, saltBytes, iterations, usages) {
  const subtle = getSubtle();
  const enc = new TextEncoder();
  const baseKey = await subtle.importKey("raw", enc.encode(String(passphrase)), "PBKDF2", false, ["deriveKey"]);
  return subtle.deriveKey(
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
 */
export async function encryptVaultPayload(payloadObj, passphrase, { hint = "", iterations = DEFAULT_ITERATIONS } = {}) {
  const pass = String(passphrase || "");
  if (pass.length < 4) {
    throw new Error("主口令长度至少 4 位");
  }
  const subtle = getSubtle();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(pass, salt, iterations, ["encrypt"]);
  const plainBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const cipherBuf = await subtle.encrypt({ name: "AES-GCM", iv }, key, plainBytes);
  return {
    format: VAULT_FORMAT,
    kdf: "PBKDF2-SHA256",
    iterations,
    cipher: "AES-256-GCM",
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: new Date().toISOString(),
    hint: hint || "WebOS 点火凭据密文保险箱"
  };
}

/**
 * Decrypt a `vault.enc.json` object with a user passphrase -> original payload object.
 */
export async function decryptVaultPayload(vaultObj, passphrase) {
  if (!vaultObj || vaultObj.format !== VAULT_FORMAT || !vaultObj.salt || !vaultObj.iv || !vaultObj.ciphertext) {
    throw new Error("无效的密文保险箱格式");
  }
  const pass = String(passphrase || "");
  if (!pass) {
    throw new Error("请输入解锁口令");
  }
  const subtle = getSubtle();
  const salt = base64ToBytes(vaultObj.salt);
  const iv = base64ToBytes(vaultObj.iv);
  const ct = base64ToBytes(vaultObj.ciphertext);
  const key = await deriveAesKey(pass, salt, vaultObj.iterations || DEFAULT_ITERATIONS, ["decrypt"]);
  try {
    const plainBuf = await subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    const text = new TextDecoder("utf-8").decode(plainBuf);
    return JSON.parse(text);
  } catch (_) {
    throw new Error("口令错误或密文已损坏，解密失败");
  }
}

/**
 * Extract the sensitive/reusable profile fields from store state to pack into the vault.
 */
export function buildVaultDataFromState(state) {
  const dp = state.deployProfile || {};
  const ic = state.ignitionConfig || {};
  return {
    v: 1,
    deployProfile: {
      tsAuthKey: dp.tsAuthKey || "",
      tsHostname: dp.tsHostname || "",
      tsAcceptRoutes: Boolean(dp.tsAcceptRoutes),
      sshPubKeys: dp.sshPubKeys || "",
      sshConfig: dp.sshConfig || "",
      defaultShell: dp.defaultShell || "powershell.exe",
      quteStartUrl: dp.quteStartUrl || "http://127.0.0.1:18999/",
      gitName: dp.gitName || "",
      gitEmail: dp.gitEmail || "",
      pipPackages: dp.pipPackages || "",
      envVars: dp.envVars || "",
      postScript: dp.postScript || ""
    },
    ignitionConfig: {
      enableKernel: ic.enableKernel !== false,
      enableTailscale: ic.enableTailscale !== false,
      enableSshd: ic.enableSshd !== false,
      enableSoftware: ic.enableSoftware !== false,
      enableWebos: ic.enableWebos !== false,
      exposeTailscaleServe: Boolean(ic.exposeTailscaleServe),
      runSandboxCheck: Boolean(ic.runSandboxCheck)
    },
    selectedSoftwareIds: Array.isArray(state.selectedSoftwareIds) ? state.selectedSoftwareIds : ["lightwan", "qutebrowser", "wezterm", "neovim"],
    softwareInstallMode: state.softwareInstallMode || "direct",
    softwareAutoLaunch: state.softwareAutoLaunch !== false
  };
}
