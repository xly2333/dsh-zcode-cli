import assert from 'node:assert/strict';
import test from 'node:test';
import { win32 } from 'node:path';

import { refreshedBuiltinConfig, registeredZcodeInstallDirs, resolveZcodeInstallDir, standardInstallDirs, zcodeCliEntry } from '../lib/bootstrap-env.js';
import { matchesEnvContract } from '../lib/zcode/process.js';

// Everything here is injected: no registry, desktop directory or environment is read.
// A query names the hive shortly (HKCU\…); reg.exe echoes the full name in its output.
const ROOT = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const PRINTED_ROOT = 'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
const KEY = `${PRINTED_ROOT}\\268ce9e6-a30b-5890-ad18-d4b3ebba5377`;
const entry = dir => win32.join(dir, 'resources', 'glm', 'zcode.cjs');
const existsIn = (...dirs) => path => dirs.some(dir => path === entry(dir));
const search = (...keys) => Buffer.from(keys.length === 0 ? '' : `${keys.join('\n\n')}\n\nEnd of search: ${keys.length} match found.\n`, 'latin1');
const location = dir => Buffer.from(`\n${KEY}\n    InstallLocation    REG_SZ    ${dir}\n\n`, 'latin1');

test('registry discovery returns the registered directory that holds a CLI entry', () => {
  const queries = [];
  const dirs = registeredZcodeInstallDirs({
    roots: [ROOT], exists: existsIn('F:\\app\\zcode'),
    run(args) { queries.push(args); return args[1] === ROOT ? search(KEY) : location('F:\\app\\zcode') },
  });
  assert.deepEqual(dirs, ['F:\\app\\zcode']);
  assert.deepEqual(queries, [['query', ROOT, '/s', '/f', 'ZCode', '/d'], ['query', KEY, '/v', 'InstallLocation']]);
});

test('registry discovery skips stale registrations and roots that cannot be searched', () => {
  const other = `${PRINTED_ROOT}\\stale`;
  const dirs = registeredZcodeInstallDirs({
    roots: ['HKCU\\missing', ROOT], exists: existsIn('D:\\Tools\\ZCode'),
    run(args) {
      if (args[1] === 'HKCU\\missing') throw new Error('reg.exe exited 1');
      return args[1] === ROOT ? search(other, KEY) : args[1] === other ? location('E:\\removed') : location('D:\\Tools\\ZCode');
    },
  });
  assert.deepEqual(dirs, ['D:\\Tools\\ZCode']);
});

test('registry discovery decodes a non-ASCII install path without knowing the console code page', () => {
  // "软件" in GBK is C8 ED BC FE; the bytes are not valid UTF-8.
  const gbkPath = Buffer.concat([Buffer.from('    InstallLocation    REG_SZ    D:\\', 'latin1'), Buffer.from([0xc8, 0xed, 0xbc, 0xfe]), Buffer.from('\\ZCode\r\n', 'latin1')]);
  const dirs = registeredZcodeInstallDirs({
    roots: [ROOT], exists: existsIn('D:\\软件\\ZCode'),
    run(args) { return args[1] === ROOT ? search(KEY) : Buffer.concat([Buffer.from(`\n${KEY}\n`, 'latin1'), gbkPath]) },
  });
  assert.deepEqual(dirs, ['D:\\软件\\ZCode']);
});

test('an ASCII registration is reported once across the candidate encodings', () => {
  const dirs = registeredZcodeInstallDirs({
    roots: [ROOT], exists: existsIn('F:\\app\\zcode'),
    run(args) { return args[1] === ROOT ? search(KEY) : location('F:\\app\\zcode') },
  });
  assert.equal(dirs.length, 1);
});

test('the CLI entry resolves for both published layouts and rejects anything else', () => {
  assert.equal(zcodeCliEntry('F:\\app\\zcode\\', path => path === entry('F:\\app\\zcode')), entry('F:\\app\\zcode'));
  const nested = win32.join('F:\\AgentData', 'cli', 'resources', 'glm', 'zcode.cjs');
  assert.equal(zcodeCliEntry('F:\\AgentData', path => path === nested), nested);
  assert.equal(zcodeCliEntry('F:\\elsewhere', () => false), undefined);
  assert.equal(zcodeCliEntry('', () => true), undefined);
  assert.equal(zcodeCliEntry(undefined, () => true), undefined);
});

test('the install directory resolves explicit, then registered, then standard locations', () => {
  const registered = { roots: [ROOT], run: args => args[1] === ROOT ? search(KEY) : location('F:\\app\\zcode') };
  const env = { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local', ProgramFiles: 'C:\\Program Files' };
  const standard = entry('C:\\Users\\u\\AppData\\Local\\Programs\\ZCode');
  assert.equal(resolveZcodeInstallDir(env, { ...registered, exists: existsIn('F:\\app\\zcode') }), 'F:\\app\\zcode');
  assert.equal(resolveZcodeInstallDir(env, { ...registered, exists: path => path === standard }), 'C:\\Users\\u\\AppData\\Local\\Programs\\ZCode');
  assert.equal(resolveZcodeInstallDir({ ...env, ZCODE_WINDOWS_APP_INSTALL_DIR: 'E:\\Custom' }, { ...registered, exists: existsIn('E:\\Custom', 'F:\\app\\zcode') }), 'E:\\Custom');
  // An explicit directory without the entry does not shadow a working registration.
  assert.equal(resolveZcodeInstallDir({ ...env, ZCODE_WINDOWS_APP_INSTALL_DIR: 'E:\\Custom' }, { ...registered, exists: existsIn('F:\\app\\zcode') }), 'F:\\app\\zcode');
  assert.equal(resolveZcodeInstallDir(env, { ...registered, exists: () => false, run() { throw new Error('reg.exe exited 1') } }), undefined);
  assert.deepEqual(standardInstallDirs({ ...env, 'ProgramFiles(x86)': 'C:\\Program Files (x86)' }), [
    'C:\\Users\\u\\AppData\\Local\\Programs\\ZCode', 'C:\\Program Files\\ZCode', 'C:\\Program Files (x86)\\ZCode',
  ]);
});

test('a stale desktop-managed runtime snapshot is refreshed; operator paths are left alone', () => {
  const dataRoot = 'C:\\Users\\u';
  const cache = version => win32.join(dataRoot, '.zcode', 'v2', 'runtime', 'provider', 'windows-x86_64', version, 'endpoint-1', 'zcode-builtin.json');
  const latest = () => cache('4.1.2');
  assert.equal(refreshedBuiltinConfig(cache('3.18.2'), { latest, dataRoot }), cache('4.1.2'));
  assert.equal(refreshedBuiltinConfig(cache('4.1.2'), { latest, dataRoot }), undefined);
  assert.equal(refreshedBuiltinConfig('F:\\app\\zcode\\resources\\config\\provider\\zcode-builtin.json', { latest, dataRoot }), undefined);
  assert.equal(refreshedBuiltinConfig(undefined, { latest, dataRoot }), undefined);
  assert.equal(refreshedBuiltinConfig(cache('3.18.2'), { latest: () => undefined, dataRoot }), undefined);
});

test('the environment contract is judged by derivation rules rather than one host\'s paths', () => {
  const env = { ZCODE_DATA_BASE_DIR: 'D:\\Data' };
  const home = 'D:\\Data\\.zcode';
  assert.equal(matchesEnvContract('ZCODE_HOME', home, env), true);
  assert.equal(matchesEnvContract('ZCODE_HOME', 'd:\\data\\.ZCODE', env), process.platform === 'win32');
  assert.equal(matchesEnvContract('ZCODE_HOME', 'D:\\Elsewhere\\.zcode', env), false);
  assert.equal(matchesEnvContract('ZCODE_DATA_BASE_DIR', 'D:\\Data', env), true);
  assert.equal(matchesEnvContract('ZCODE_DATA_BASE_DIR', 'relative', env), false);
  assert.equal(matchesEnvContract('ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', 'F:\\app\\zcode\\resources\\config\\provider\\zcode-builtin.json', env), true);
  assert.equal(matchesEnvContract('ZCODE_PERSONAL_PROVIDER_CONFIG_FILE', 'D:\\Data\\.dsh\\zcode-provider\\provider_config.cli.json', env), true);
  // The desktop's own personal config routes model calls back into DSH.
  assert.equal(matchesEnvContract('ZCODE_PERSONAL_PROVIDER_CONFIG_FILE', 'D:\\Data\\.zcode\\v2\\provider_config.json', env), false);
  assert.equal(matchesEnvContract('NODE_OPTIONS', '--dns-result-order=ipv4first', env), true);
  assert.equal(matchesEnvContract('NODE_OPTIONS', '--require C:\\evil.js', env), false);
  assert.equal(matchesEnvContract('NODE_OPTIONS', '', env), false);
});
