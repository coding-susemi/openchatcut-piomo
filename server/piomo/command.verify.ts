import assert from 'node:assert/strict';
import { piomoCommand } from './command';

const direct = piomoCommand('C:\\tools\\omo.exe', ['--version'], 'win32');
assert.deepEqual(direct, { executable: 'C:\\tools\\omo.exe', args: ['--version'] },
  'native executables spawn directly');

const shim = piomoCommand('C:\\Users\\me\\omo.cmd', ['-p', '-', '--mode', 'json'], 'win32');
assert.match(shim.executable, /cmd\.exe$/i, 'a .cmd shim runs through cmd.exe');
assert.deepEqual(shim.args.slice(0, 3), ['/d', '/s', '/c'], 'cmd receives the /d /s /c contract');
assert.equal(shim.windowsVerbatimArguments, true, 'verbatim arguments keep quoting intact');
const commandLine = shim.args[3] ?? '';
assert.match(commandLine, /^".*omo\.cmd/, 'the executable is quoted');
assert.match(commandLine, /--mode/, 'arguments are forwarded');

const posix = piomoCommand('/usr/local/bin/omo', ['-p', '-'], 'linux');
assert.deepEqual(posix, { executable: '/usr/local/bin/omo', args: ['-p', '-'] },
  'non-Windows platforms spawn directly');

console.log('piomo command verify passed');
