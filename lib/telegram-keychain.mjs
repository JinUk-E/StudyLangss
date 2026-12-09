import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

export function createTelegramKeychain(root, run = invoke) {
  const script = resolve(root, 'scripts/telegram-keychain.swift');
  return {
    async status() { return (await run(script, 'status')) === 'configured'; },
    async read() { return await run(script, 'read'); },
    async save(token) {
      if (typeof token !== 'string' || !/^[0-9]{5,20}:[A-Za-z0-9_-]{20,200}$/.test(token)) throw Object.assign(new Error('텔레그램 봇 토큰 형식을 확인해 주세요.'), { status: 400 });
      if (await run(script, 'save', token) !== 'saved') throw new Error('Keychain failed');
    }
  };
}

function invoke(script, action, input = '') {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('/usr/bin/swift', [script, action], { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME || '' } });
    let output = ''; let settled = false;
    const timer = setTimeout(() => { child.kill(); finish(new Error('Keychain unavailable')); }, 30000);
    function finish(error, value) { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolvePromise(value); }
    child.stdout.on('data', chunk => { output += chunk.toString(); if (output.length > 256) { child.kill(); finish(new Error('Keychain unavailable')); } });
    child.on('error', () => finish(new Error('Keychain unavailable')));
    child.on('close', code => code === 0 ? finish(null, output.trim()) : finish(new Error('Keychain unavailable')));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
