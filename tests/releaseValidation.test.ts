import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  validateReleaseAssets,
  reconcileManifest,
  validateManifest,
  verifyMinisign,
  REQUIRED_PLATFORMS,
} from "../scripts/validate-release.js";

function createTestKeypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const rawPub = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url");
  const keyId = crypto.randomBytes(8);
  const pubAlgo = Buffer.from("Ed");
  const pubBuf = Buffer.concat([pubAlgo, keyId, rawPub]);
  const pubText = `untrusted comment: minisign public key ${keyId.toString("hex").toUpperCase()}\n${pubBuf.toString("base64")}\n`;

  function sign(data: Buffer | string) {
    const dataBuf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const sig = crypto.sign(null, crypto.createHash("blake2b512").update(dataBuf).digest(), privateKey);
    const sigAlgo = Buffer.from("ED");
    const sigBuf = Buffer.concat([sigAlgo, keyId, sig]);
    const trustedComment = `trusted comment: timestamp:${Math.floor(Date.now() / 1000)}\tfile:test`;
    const commentBuf = Buffer.from(trustedComment.slice("trusted comment: ".length));
    const toSignGlobal = Buffer.concat([sig, commentBuf]);
    const globalSig = crypto.sign(null, toSignGlobal, privateKey);
    return `untrusted comment: signature from tauri secret key\n${sigBuf.toString("base64")}\n${trustedComment}\n${globalSig.toString("base64")}\n`;
  }

  return { publicKey: pubText, sign, keyId };
}

const testKeys = createTestKeypair();

const sampleValidAssets = [
  { name: "Lyra_2.0.29_amd64.AppImage", size: 92924408, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_amd64.AppImage" },
  { name: "Lyra_2.0.29_amd64.AppImage.sig", size: 416, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_amd64.AppImage.sig" },
  { name: "Lyra_2.0.29_amd64.deb", size: 12845446, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_amd64.deb" },
  { name: "Lyra_2.0.29_amd64.deb.sig", size: 408, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_amd64.deb.sig" },
  { name: "Lyra-2.0.29-1.x86_64.rpm", size: 12847344, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra-2.0.29-1.x86_64.rpm" },
  { name: "Lyra-2.0.29-1.x86_64.rpm.sig", size: 412, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra-2.0.29-1.x86_64.rpm.sig" },
  { name: "Lyra_2.0.29_x64_es-ES.msi", size: 12754944, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_x64_es-ES.msi" },
  { name: "Lyra_2.0.29_x64_es-ES.msi.sig", size: 416, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_x64_es-ES.msi.sig" },
  { name: "Lyra_2.0.29_x64-setup.exe", size: 11305680, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_x64-setup.exe" },
  { name: "Lyra_2.0.29_x64-setup.exe.sig", size: 416, url: "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_x64-setup.exe.sig" },
];

const mockInstallerData: Record<string, Buffer> = {
  "Lyra_2.0.29_amd64.AppImage": Buffer.from("AppImage binary bytes 2.0.29"),
  "Lyra_2.0.29_amd64.deb": Buffer.from("Debian deb binary bytes 2.0.29"),
  "Lyra-2.0.29-1.x86_64.rpm": Buffer.from("RPM package binary bytes 2.0.29"),
  "Lyra_2.0.29_x64_es-ES.msi": Buffer.from("Windows MSI binary bytes 2.0.29"),
  "Lyra_2.0.29_x64-setup.exe": Buffer.from("NSIS setup exe binary bytes 2.0.29"),
};

const mockSignatures: Record<string, string> = {
  "Lyra_2.0.29_amd64.AppImage.sig": testKeys.sign(mockInstallerData["Lyra_2.0.29_amd64.AppImage"]),
  "Lyra_2.0.29_amd64.deb.sig": testKeys.sign(mockInstallerData["Lyra_2.0.29_amd64.deb"]),
  "Lyra-2.0.29-1.x86_64.rpm.sig": testKeys.sign(mockInstallerData["Lyra-2.0.29-1.x86_64.rpm"]),
  "Lyra_2.0.29_x64_es-ES.msi.sig": testKeys.sign(mockInstallerData["Lyra_2.0.29_x64_es-ES.msi"]),
  "Lyra_2.0.29_x64-setup.exe.sig": testKeys.sign(mockInstallerData["Lyra_2.0.29_x64-setup.exe"]),
};

const getSigMock = (sigName: string) => mockSignatures[sigName] || testKeys.sign("defaultData");

test("validateReleaseAssets: succeeds when all 5 packages and .sig exist with positive size", () => {
  const map = validateReleaseAssets(sampleValidAssets) as Record<string, unknown>;
  assert.ok(map["AppImage"]);
  assert.ok(map["DEB"]);
  assert.ok(map["RPM"]);
  assert.ok(map["MSI"]);
  assert.ok(map["NSIS"]);
});

test("validateReleaseAssets: throws if a binary package is missing", () => {
  const incomplete = sampleValidAssets.filter((a) => !a.name.endsWith(".rpm"));
  assert.throws(() => validateReleaseAssets(incomplete), /RPM.*ausente/);
});

test("validateReleaseAssets rejects a signature with a different installer name", () => {
  const wrong = sampleValidAssets.map(asset => asset.name.endsWith(".rpm.sig")
    ? { ...asset, name: "another.rpm.sig" } : asset);
  assert.throws(() => validateReleaseAssets(wrong), /RPM.*ausente/);
});

test("validateReleaseAssets: throws if an asset is 0 bytes (corrupt upload)", () => {
  const corrupted = sampleValidAssets.map((a) =>
    a.name.endsWith(".msi") ? { ...a, size: 0 } : a
  );
  assert.throws(() => validateReleaseAssets(corrupted), /MSI vacío/);
});

test("reconcileManifest: generates complete manifest when latest.json is initially missing", () => {
  const assetMap = validateReleaseAssets(sampleValidAssets);
  const { manifest, wasModified } = reconcileManifest(
    null,
    "2.0.29",
    "Release notes",
    assetMap,
    getSigMock
  );

  assert.equal(wasModified, true);
  assert.equal(manifest.version, "2.0.29");
  for (const platform of REQUIRED_PLATFORMS) {
    assert.ok(manifest.platforms[platform], `Missing platform ${platform}`);
    assert.ok(manifest.platforms[platform].signature.startsWith("untrusted comment:"));
    assert.ok(manifest.platforms[platform].url.startsWith("https://github.com/gixi404/lyra/releases/download/"));
  }
});

test("reconcileManifest: heals dropped platforms when concurrent runner overwrites latest.json", () => {
  const assetMap = validateReleaseAssets(sampleValidAssets);
  // Simula que el runner de Windows sobrescribió latest.json dejando solo plataformas Windows
  const windowsOnlyManifest = {
    version: "2.0.29",
    notes: "Windows build",
    pub_date: "2026-11-03T00:00:00Z",
    platforms: {
      "windows-x86_64": { signature: mockSignatures["Lyra_2.0.29_x64_es-ES.msi.sig"], url: sampleValidAssets[6].url },
      "windows-x86_64-msi": { signature: mockSignatures["Lyra_2.0.29_x64_es-ES.msi.sig"], url: sampleValidAssets[6].url },
      "windows-x86_64-nsis": { signature: mockSignatures["Lyra_2.0.29_x64-setup.exe.sig"], url: sampleValidAssets[8].url },
    },
  };

  const { manifest, wasModified } = reconcileManifest(
    windowsOnlyManifest,
    "2.0.29",
    "Release notes",
    assetMap,
    getSigMock
  );

  assert.equal(wasModified, true);
  // Todas las plataformas Linux fueron recuperadas de los artefactos
  assert.ok(manifest.platforms["linux-x86_64"]);
  assert.ok(manifest.platforms["linux-x86_64-appimage"]);
  assert.ok(manifest.platforms["linux-x86_64-deb"]);
  assert.ok(manifest.platforms["linux-x86_64-rpm"]);
  assert.equal(manifest.platforms["linux-x86_64-rpm"].signature, mockSignatures["Lyra-2.0.29-1.x86_64.rpm.sig"]);
});

test("reconcileManifest: does not modify manifest when all platforms and signatures match", () => {
  const assetMap = validateReleaseAssets(sampleValidAssets);
  const { manifest: fullManifest } = reconcileManifest(null, "2.0.29", "Notes", assetMap, getSigMock);

  const result = reconcileManifest(fullManifest, "2.0.29", "Notes", assetMap, getSigMock);
  assert.equal(result.wasModified, false);
});

test("reconcileManifest: normalizes draft untagged asset URLs to canonical version tag URLs", () => {
  const draftAssets = sampleValidAssets.map(asset => ({
    ...asset,
    url: `https://github.com/gixi404/lyra/releases/download/untagged-8745355aec50e74ccbdb/${asset.name}`,
  }));
  const assetMap = validateReleaseAssets(draftAssets);
  const { manifest, wasModified } = reconcileManifest(null, "2.0.29", "Notes", assetMap, getSigMock);

  assert.equal(wasModified, true);
  assert.equal(
    manifest.platforms["linux-x86_64"].url,
    "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_amd64.AppImage"
  );
  assert.ok(validateManifest(manifest, "2.0.29", assetMap, {
    publicKey: testKeys.publicKey,
    getBinaryData: (name: string) => mockInstallerData[name],
  }));

  // Also repairs an existing manifest that already contains an untagged draft URL
  const staleManifest = JSON.parse(JSON.stringify(manifest));
  staleManifest.platforms["linux-x86_64"].url =
    "https://github.com/gixi404/lyra/releases/download/untagged-8745355aec50e74ccbdb/Lyra_2.0.29_amd64.AppImage";
  const healed = reconcileManifest(staleManifest, "2.0.29", "Notes", assetMap, getSigMock);
  assert.equal(healed.wasModified, true);
  assert.equal(
    healed.manifest.platforms["linux-x86_64"].url,
    "https://github.com/gixi404/lyra/releases/download/v2.0.29/Lyra_2.0.29_amd64.AppImage"
  );
});

test("validateManifest: validates a 100% correct manifest and rejects invalid ones", () => {
  const assetMap = validateReleaseAssets(sampleValidAssets);
  const { manifest } = reconcileManifest(null, "2.0.29", "Notes", assetMap, getSigMock);

  // Correct manifest passes with public key and installer data verification
  assert.ok(validateManifest(manifest, "2.0.29", assetMap, {
    publicKey: testKeys.publicKey,
    getBinaryData: (name: string) => mockInstallerData[name],
  }));

  // Version mismatch fails
  assert.throws(() => validateManifest(manifest, "2.0.30", assetMap, { publicKey: testKeys.publicKey }), /no coincide con la versión esperada/);

  // Missing platform fails
  const missingDeb = JSON.parse(JSON.stringify(manifest));
  delete missingDeb.platforms["linux-x86_64-deb"];
  assert.throws(() => validateManifest(missingDeb, "2.0.29", assetMap, { publicKey: testKeys.publicKey }), /linux-x86_64-deb' no está presente/);

  // Invalid URL host/scheme fails
  const badUrl = JSON.parse(JSON.stringify(manifest));
  badUrl.platforms["linux-x86_64"].url = "http://malicious.com/appimage";
  assert.throws(() => validateManifest(badUrl, "2.0.29", assetMap, { publicKey: testKeys.publicKey }), /URL no autorizada/);

  // Corrupted / empty signature fails
  const badSig = JSON.parse(JSON.stringify(manifest));
  badSig.platforms["linux-x86_64-rpm"].signature = "";
  assert.throws(() => validateManifest(badSig, "2.0.29", assetMap, { publicKey: testKeys.publicKey }), /Firma ausente o vacía/);

  // Fictitious / placeholder signature fails format audit
  const fakeSig = JSON.parse(JSON.stringify(manifest));
  fakeSig.platforms["linux-x86_64-deb"].signature = "untrusted comment: signature from tauri secret key\nRURi...DebSig";
  assert.throws(() => validateManifest(fakeSig, "2.0.29", assetMap, { publicKey: testKeys.publicKey }), /Firma Minisign con formato anómalo/);

  // Signature signed by a different key fails key ID match
  const otherKeys = createTestKeypair();
  assert.throws(() => validateManifest(manifest, "2.0.29", assetMap, { publicKey: otherKeys.publicKey }), /no coincide con la clave pública del actualizador/);

  // Cryptographic mismatch with tampered installer bytes fails verification
  assert.throws(() => validateManifest(manifest, "2.0.29", assetMap, {
    publicKey: testKeys.publicKey,
    getBinaryData: (name: string) => name === "Lyra_2.0.29_amd64.deb" ? Buffer.from("tampered bytes") : mockInstallerData[name],
  }), /Verificación criptográfica Ed25519 fallida/);
});

test("verifyMinisign: cryptographically verifies Ed25519 payload and rejects tampered bytes", () => {
  const data = Buffer.from("Lyra package content");
  const signature = testKeys.sign(data);

  assert.equal(verifyMinisign(data, signature, testKeys.publicKey), true);
  assert.throws(() => verifyMinisign(data, signature.replace("file:test", "file:altered"), testKeys.publicKey), /firma global/i);
  assert.throws(() => verifyMinisign(data, `${signature.trimEnd()}!`, testKeys.publicKey), /Base64.*inválida/);
  assert.throws(() => verifyMinisign(Buffer.from("Tampered content"), signature, testKeys.publicKey), /Verificación criptográfica Ed25519 fallida/);

  const otherKey = createTestKeypair();
  assert.throws(() => verifyMinisign(data, signature, otherKey.publicKey), /Key ID de la firma .* no coincide con la clave pública/);
});
