#!/usr/bin/env node

/**
 * Validates the integrity of a GitHub release before publishing.
 * Verifies that:
 * 1. All required binary assets exist and have non-zero size.
 * 2. All required Minisign signature assets (.sig) exist and have non-zero size.
 * 3. latest.json exists, is coherent, matches tag version, and contains all platforms:
 *    - linux-x86_64 (AppImage)
 *    - linux-x86_64-appimage (AppImage)
 *    - linux-x86_64-deb (DEB)
 *    - linux-x86_64-rpm (RPM)
 *    - windows-x86_64 (MSI)
 *    - windows-x86_64-msi (MSI)
 *    - windows-x86_64-nsis (NSIS setup.exe)
 * 4. Detects and heals any manifest corruption or dropped platforms caused by
 *    concurrent matrix runners overwriting latest.json.
 * 5. Verifies each installer against its signature and the updater's public key.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REQUIRED_PLATFORMS = [
  "linux-x86_64",
  "linux-x86_64-appimage",
  "linux-x86_64-deb",
  "linux-x86_64-rpm",
  "windows-x86_64",
  "windows-x86_64-msi",
  "windows-x86_64-nsis",
];

export const EXPECTED_PACKAGES = [
  { platform: "AppImage", binaryPattern: /\.AppImage$/ },
  { platform: "DEB", binaryPattern: /\.deb$/ },
  { platform: "RPM", binaryPattern: /\.rpm$/ },
  { platform: "MSI", binaryPattern: /\.msi$/ },
  { platform: "NSIS", binaryPattern: /-setup\.exe$/ },
];

export const PLATFORM_MAPPING = {
  "linux-x86_64": "AppImage",
  "linux-x86_64-appimage": "AppImage",
  "linux-x86_64-deb": "DEB",
  "linux-x86_64-rpm": "RPM",
  "windows-x86_64": "MSI",
  "windows-x86_64-msi": "MSI",
  "windows-x86_64-nsis": "NSIS",
};

/**
 * Validates that all required binary artifacts and corresponding .sig signatures are present in the asset list.
 */
export function validateReleaseAssets(assets) {
  if (!assets || !Array.isArray(assets) || assets.length === 0) {
    throw new Error("La release no contiene ningún archivo o la lista de artefactos está vacía.");
  }

  const missingArtifacts = [];
  const platformAssetMap = {};

  for (const pkg of EXPECTED_PACKAGES) {
    const binaries = assets.filter(asset => pkg.binaryPattern.test(asset.name));
    const binAsset = binaries[0];
    if (binaries.length > 1) {
      missingArtifacts.push(`Más de un instalador coincide con ${pkg.platform}.`);
    }
    const sigAsset = binAsset && assets.find(asset => asset.name === `${binAsset.name}.sig`);

    if (!binAsset) {
      missingArtifacts.push(`Binario para ${pkg.platform} (patrón: ${pkg.binaryPattern}) ausente.`);
    } else if (binAsset.size <= 0) {
      missingArtifacts.push(`Binario para ${pkg.platform} vacío (${binAsset.name}, 0 bytes).`);
    }

    if (!sigAsset) {
      missingArtifacts.push(`Firma para ${pkg.platform} (${binAsset?.name ?? "instalador"}.sig) ausente.`);
    } else if (sigAsset.size <= 0) {
      missingArtifacts.push(`Firma para ${pkg.platform} vacía (${sigAsset.name}, 0 bytes).`);
    }

    if (binAsset && sigAsset) {
      platformAssetMap[pkg.platform] = { binary: binAsset, sig: sigAsset };
    }
  }

  if (missingArtifacts.length > 0) {
    throw new Error(`Artefactos faltantes o corruptos en la release:\n  - ${missingArtifacts.join("\n  - ")}`);
  }

  return platformAssetMap;
}

/**
 * Reconciles the manifest against the uploaded assets and their signatures.
 * Automatically restores missing platform entries if concurrent runners overwrote latest.json.
 */
export function reconcileManifest(existingManifest, expectedVersion, releaseNotes, platformAssetMap, getSigContent) {
  let wasModified = false;
  let manifest = existingManifest;

  if (!manifest) {
    wasModified = true;
    manifest = {
      version: expectedVersion,
      notes: releaseNotes || `Lyra v${expectedVersion}`,
      pub_date: new Date().toISOString(),
      platforms: {},
    };
  } else {
    // Clone to prevent mutating argument directly
    manifest = JSON.parse(JSON.stringify(manifest));
    if (manifest.version !== expectedVersion) {
      manifest.version = expectedVersion;
      wasModified = true;
    }
    if (!manifest.platforms || typeof manifest.platforms !== "object") {
      manifest.platforms = {};
      wasModified = true;
    }
  }

  for (const platformKey of REQUIRED_PLATFORMS) {
    const pkgName = PLATFORM_MAPPING[platformKey];
    const expectedInfo = platformAssetMap[pkgName];
    if (!expectedInfo) continue;

    const expectedUrl = `https://github.com/gixi404/lyra/releases/download/v${expectedVersion}/${expectedInfo.binary.name}`;
    const currentEntry = manifest.platforms[platformKey];
    if (!currentEntry || !currentEntry.url || !currentEntry.signature) {
      const sigContent = getSigContent(expectedInfo.sig.name);
      manifest.platforms[platformKey] = {
        signature: sigContent,
        url: expectedUrl,
      };
      wasModified = true;
    } else {
      const expectedSig = getSigContent(expectedInfo.sig.name);
      if (currentEntry.signature.trim() !== expectedSig.trim()) {
        currentEntry.signature = expectedSig;
        wasModified = true;
      }
      if (currentEntry.url !== expectedUrl) {
        currentEntry.url = expectedUrl;
        wasModified = true;
      }
    }
  }

  return { manifest, wasModified };
}

function decodeMinisignBase64(value) {
  const result = Buffer.from(value, "base64");
  if (result.toString("base64") !== value) throw new Error("Codificación Base64 de Minisign inválida.");
  return result;
}

export function decodeMinisignText(value) {
  const text = String(value || "").trim();
  return text.startsWith("untrusted comment:") ? `${text}\n` : decodeMinisignBase64(text).toString("utf8");
}

export function parseMinisignPublicKey(pubkeyText) {
  const raw = decodeMinisignText(pubkeyText);
  const lines = raw.trim().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const keyLine = lines.length > 1 ? lines[1] : lines[0];
  const buf = decodeMinisignBase64(keyLine);
  if (buf.length !== 42) throw new Error(`Longitud de clave pública Minisign inválida (${buf.length} bytes, esperados 42).`);
  const algo = buf.subarray(0, 2).toString("utf8");
  if (algo !== "Ed") throw new Error(`Algoritmo de clave pública Minisign no soportado: '${algo}'.`);
  const keyId = buf.subarray(2, 10);
  const rawPub = buf.subarray(10, 42);
  const keyObject = crypto.createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: rawPub.toString("base64url") },
    format: "jwk",
  });
  return { keyId, rawPub, keyObject };
}

export function parseMinisignSignature(sigText) {
  const raw = decodeMinisignText(sigText);
  const [comment, sigLine, trustedComment, globalSigLine] = raw.trimEnd().split(/\r?\n/);
  const prefix = "trusted comment: ";
  if (!comment?.startsWith("untrusted comment:") || !sigLine || !trustedComment?.startsWith(prefix) || !globalSigLine) {
    throw new Error("Firma Minisign con formato anómalo: falta la firma global o su comentario.");
  }
  const buf = decodeMinisignBase64(sigLine);
  if (buf.length !== 74) {
    throw new Error(`Firma Minisign con longitud inválida (${buf.length} bytes, esperados 74).`);
  }
  const algo = buf.subarray(0, 2).toString("utf8");
  if (algo !== "ED" && algo !== "Ed") {
    throw new Error(`Algoritmo de firma Minisign no soportado: '${algo}'.`);
  }
  const keyId = buf.subarray(2, 10);
  const sig = buf.subarray(10, 74);
  const globalSig = decodeMinisignBase64(globalSigLine);
  if (globalSig.length !== 64) throw new Error("Firma global Minisign con longitud inválida.");
  return { keyId, sig, prehashed: algo === "ED", trustedComment: trustedComment.slice(prefix.length), globalSig };
}

export function verifyMinisign(data, sigText, pubkeyText) {
  const pub = parseMinisignPublicKey(pubkeyText);
  const sig = parseMinisignSignature(sigText);
  if (!sig.keyId.equals(pub.keyId)) {
    throw new Error(`Key ID de la firma (${sig.keyId.toString("hex").toUpperCase()}) no coincide con la clave pública (${pub.keyId.toString("hex").toUpperCase()}).`);
  }
  const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const payload = sig.prehashed ? crypto.createHash("blake2b512").update(dataBuf).digest() : dataBuf;
  if (!crypto.verify(null, payload, pub.keyObject, sig.sig)) {
    throw new Error("Verificación criptográfica Ed25519 fallida: los bytes del instalador no coinciden con la firma.");
  }
  if (!crypto.verify(null, Buffer.concat([sig.sig, Buffer.from(sig.trustedComment)]), pub.keyObject, sig.globalSig)) {
    throw new Error("Firma global Minisign inválida.");
  }
  return true;
}

export function getUpdaterPublicKey() {
  try {
    const configPath = new URL("../src-tauri/tauri.conf.json", import.meta.url);
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    return config.plugins?.updater?.pubkey || null;
  } catch {
    return null;
  }
}

/**
 * Strictly audits the contents of latest.json.
 */
export function validateManifest(manifest, expectedVersion, platformAssetMap, options = {}) {
  if (!manifest) {
    throw new Error("latest.json no existe o es nulo.");
  }

  if (manifest.version !== expectedVersion) {
    throw new Error(`Versión en latest.json ('${manifest.version}') no coincide con la versión esperada ('${expectedVersion}').`);
  }

  if (!manifest.platforms || typeof manifest.platforms !== "object") {
    throw new Error("latest.json no contiene un objeto 'platforms' válido.");
  }

  const publicKey = options.publicKey ?? getUpdaterPublicKey();
  const parsedPub = publicKey ? parseMinisignPublicKey(publicKey) : null;

  for (const platformKey of REQUIRED_PLATFORMS) {
    const entry = manifest.platforms[platformKey];
    if (!entry) {
      throw new Error(`Plataforma requerida '${platformKey}' no está presente en latest.json.`);
    }

    if (!entry.url || typeof entry.url !== "string") {
      throw new Error(`URL ausente o inválida en latest.json para '${platformKey}'.`);
    }

    if (!entry.url.startsWith("https://github.com/gixi404/lyra/releases/download/")) {
      throw new Error(`URL no autorizada para '${platformKey}': '${entry.url}'. Debe apuntar a GitHub Releases HTTPS oficial.`);
    }

    if (!entry.signature || typeof entry.signature !== "string" || entry.signature.trim().length === 0) {
      throw new Error(`Firma ausente o vacía en latest.json para '${platformKey}'.`);
    }

    // Strictly validate Minisign signature structure and key ID
    const parsedSig = parseMinisignSignature(entry.signature);
    if (parsedPub && !parsedSig.keyId.equals(parsedPub.keyId)) {
      throw new Error(`Firma de '${platformKey}' tiene un key ID ('${parsedSig.keyId.toString("hex").toUpperCase()}') que no coincide con la clave pública del actualizador ('${parsedPub.keyId.toString("hex").toUpperCase()}').`);
    }

    // Verify corresponding binary file in URL matches asset
    const pkgName = PLATFORM_MAPPING[platformKey];
    const expectedBinary = platformAssetMap[pkgName]?.binary;
    const expectedBinaryName = expectedBinary?.name;
    const expectedUrl = `https://github.com/gixi404/lyra/releases/download/v${expectedVersion}/${expectedBinaryName}`;
    if (expectedBinaryName && entry.url !== expectedUrl) {
      throw new Error(`URL de '${platformKey}' apunta a '${entry.url}', pero se esperaba '${expectedBinaryName}'.`);
    }

    // Cryptographic verification against installer bytes if data or getter is provided
    const binaryData = options.getBinaryData
      ? options.getBinaryData(expectedBinaryName || pkgName)
      : platformAssetMap[pkgName]?.data;
    if (binaryData && publicKey) {
      verifyMinisign(binaryData, entry.signature, publicKey);
    }
  }

  return true;
}

// ---------------------------------------------------------
// CLI Execution
// ---------------------------------------------------------

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  const tagArg = args.find((a) => !a.startsWith("--"));
  const checkOnly = args.includes("--check-only");

  function log(msg) {
    console.log(`\x1b[36m[release-validator]\x1b[0m ${msg}`);
  }
  function success(msg) {
    console.log(`\x1b[32m✔ ${msg}\x1b[0m`);
  }
  function warn(msg) {
    console.log(`\x1b[33m⚠ ${msg}\x1b[0m`);
  }
  function fail(msg) {
    console.error(`\x1b[31m✖ ERROR: ${msg}\x1b[0m`);
    process.exit(1);
  }

  function ghCapture(...args) {
    return execFileSync("gh", args, { encoding: "utf8" }).trim();
  }

  if (!tagArg) {
    fail("Falta el argumento del tag de release (ej: v2.0.29)");
  }

  const tag = tagArg.startsWith("v") ? tagArg : `v${tagArg}`;
  if (!/^v\d+\.\d+\.\d+(-[a-zA-Z0-9.]+)?$/.test(tag)) fail("Se esperaba un tag de versión válido.");
  const expectedVersion = tag.replace(/^v/, "");

  log(`Iniciando validación de integridad para release: ${tag} (versión esperada: ${expectedVersion})`);

  let releaseData;
  try {
    const jsonStr = ghCapture("release", "view", tag, "--json", "tagName,isDraft,assets,body");
    releaseData = JSON.parse(jsonStr);
  } catch (err) {
    fail(`No se pudo consultar la release ${tag} con 'gh release view': ${err.message}`);
  }

  const assets = releaseData.assets || [];
  log(`Se encontraron ${assets.length} artefactos adjuntos a la release ${tag}`);

  let platformAssetMap;
  try {
    platformAssetMap = validateReleaseAssets(assets);
    for (const pkg of EXPECTED_PACKAGES) {
      const info = platformAssetMap[pkg.platform];
      success(`Artefactos presentes para ${pkg.platform}: ${info.binary.name} (${info.binary.size} bytes) + ${info.sig.name}`);
    }
  } catch (err) {
    fail(err.message);
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lyra-release-val-"));

  function downloadAsset(assetName) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(assetName)) {
      throw new Error(`Nombre de artefacto no válido: ${assetName}`);
    }
    const destPath = path.join(tempDir, assetName);
    if (!fs.existsSync(destPath)) {
      ghCapture("release", "download", tag, "--pattern", assetName, "--dir", tempDir);
    }
    return destPath;
  }

  const readAssetText = name => fs.readFileSync(downloadAsset(name), "utf8").trim();

  try {
    let latestJson = null;
    if (assets.some(asset => asset.name === "latest.json")) {
      const rawContent = readAssetText("latest.json");
      try {
        latestJson = JSON.parse(rawContent);
      } catch (error) {
        warn(`latest.json no es un JSON parseable: ${error.message}`);
      }
    }

    const { manifest, wasModified } = reconcileManifest(
      latestJson, expectedVersion, releaseData.body, platformAssetMap, readAssetText
    );
    const config = JSON.parse(fs.readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
    const updaterPubkey = config.plugins.updater.pubkey;
    const publicKeyPath = path.join(tempDir, "updater.minisign.pub");
    fs.writeFileSync(publicKeyPath, decodeMinisignText(updaterPubkey));

    for (const { binary, sig } of Object.values(platformAssetMap)) {
      const installer = downloadAsset(binary.name);
      const installerBytes = fs.readFileSync(installer);
      const sigContent = readAssetText(sig.name);
      // Cryptographically verify binary against .sig using node:crypto Ed25519
      try {
        verifyMinisign(installerBytes, sigContent, updaterPubkey);
      } catch (error) {
        throw new Error(`Firma criptográfica inválida para ${binary.name}: ${error.message}`, { cause: error });
      }

      const signature = path.join(tempDir, `${binary.name}.minisig`);
      fs.writeFileSync(signature, decodeMinisignText(sigContent));
      try {
        execFileSync("minisign", ["-V", "-m", installer, "-x", signature, "-p", publicKeyPath], { encoding: "utf8" });
      } catch (error) {
        if (error.code !== "ENOENT") {
          throw new Error(`Firma criptográfica inválida para ${binary.name}: ${error.stderr?.trim() || error.message}`, { cause: error });
        }
      }
      success(`Firma criptográfica verificada: ${binary.name}`);
    }

    validateManifest(manifest, expectedVersion, platformAssetMap);
    if (wasModified && checkOnly) throw new Error("latest.json requiere reconciliación en modo --check-only.");

    if (wasModified) {
      const manifestPath = path.join(tempDir, "latest.json");
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
      execFileSync("gh", ["release", "upload", tag, manifestPath, "--clobber"], { stdio: "inherit" });
      success("latest.json unificado y subido con éxito a la release");
    }
    success(`Integridad de la release ${tag} verificada.`);
  } catch (error) {
    console.error(`\x1b[31m✖ ERROR: ${error.message}\x1b[0m`);
    process.exitCode = 1;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
