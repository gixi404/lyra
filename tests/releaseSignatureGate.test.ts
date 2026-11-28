import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const minisignAvailable = process.platform !== "win32" && spawnSync("minisign", ["-v"]).status === 0;

test("release CLI verifies real signatures before uploading the manifest", { skip: !minisignAvailable }, () => {
  const dir = mkdtempSync(join(tmpdir(), "lyra-signature-test-"));
  try {
    for (const name of ["scripts", "src-tauri", "bin", "assets"]) mkdirSync(join(dir, name));
    const validator = join(dir, "scripts", "validate-release.js");
    copyFileSync(new URL("../scripts/validate-release.js", import.meta.url), validator);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
    const publicKey = join(dir, "test.pub");
    const privateKey = join(dir, "test.key");
    execFileSync("minisign", ["-G", "-W", "-p", publicKey, "-s", privateKey]);
    writeFileSync(join(dir, "src-tauri", "tauri.conf.json"), JSON.stringify({
      plugins: { updater: { pubkey: readFileSync(publicKey).toString("base64") } },
    }));

    const tag = "v2.1.1";
    const installers = ["Lyra.AppImage", "Lyra.deb", "Lyra.rpm", "Lyra.msi", "Lyra-setup.exe"];
    const assets = [];
    for (const name of installers) {
      const installer = join(dir, "assets", name);
      const signature = `${installer}.sig`;
      writeFileSync(installer, `Test installer ${name}`);
      execFileSync("minisign", ["-S", "-m", installer, "-x", signature, "-s", privateKey]);
      writeFileSync(signature, readFileSync(signature).toString("base64"));
      for (const asset of [name, `${name}.sig`]) {
        assets.push({ name: asset, size: readFileSync(join(dir, "assets", asset)).length,
          url: `https://github.com/gixi404/lyra/releases/download/${tag}/${asset}` });
      }
    }
    writeFileSync(join(dir, "release.json"), JSON.stringify({ tagName: tag, assets, body: "Test notes" }));
    const uploaded = join(dir, "uploaded.json");
    writeFileSync(join(dir, "bin", "gh"), `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const [, , , operation, , ...args] = process.argv;
const root = process.env.LYRA_TEST_RELEASE_ROOT;
if (operation === 'view') process.stdout.write(fs.readFileSync(path.join(root, 'release.json')));
else if (operation === 'download') {
  const name = args[args.indexOf('--pattern') + 1];
  fs.copyFileSync(path.join(root, 'assets', name), path.join(args[args.indexOf('--dir') + 1], name));
} else if (operation === 'upload') fs.copyFileSync(args[0], path.join(root, 'uploaded.json'));
else process.exitCode = 1;
`, { mode: 0o755 });
    const validate = () => spawnSync(process.execPath, [validator, tag], {
      env: { ...process.env, PATH: `${join(dir, "bin")}${delimiter}${process.env.PATH}`, LYRA_TEST_RELEASE_ROOT: dir },
      encoding: "utf8",
    });

    const valid = validate();
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(JSON.parse(readFileSync(uploaded, "utf8")).version, "2.1.1");

    rmSync(uploaded);
    appendFileSync(join(dir, "assets", "Lyra.msi"), "tampered");
    const invalid = validate();
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /Firma criptográfica inválida para Lyra\.msi/);
    assert.equal(existsSync(uploaded), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
