import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createSecureUuid, sha256Hex } from '../../src/web/crypto-helpers.js';
import { createRequestUuid } from '../../src/web/message-retries.js';
import { verifyModelTextChunk } from '../../src/web/model-draft-resume.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('secure UUID helpers', () => {
  it('uses secure random values when randomUUID is unavailable', () => {
    vi.stubGlobal('crypto', {
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(0);
        return bytes;
      },
    });

    expect(createSecureUuid()).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('does not use Math.random for secure UUIDs when Web Crypto is unavailable', () => {
    vi.stubGlobal('crypto', undefined);
    const random = vi.spyOn(Math, 'random');

    expect(() => createSecureUuid()).toThrow('Secure random values are unavailable');
    expect(random).not.toHaveBeenCalled();
  });

  it('falls back to secure random bytes when randomUUID throws', () => {
    vi.stubGlobal('crypto', {
      randomUUID() {
        throw new Error('randomUUID unavailable');
      },
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(0);
        return bytes;
      },
    });

    expect(createSecureUuid()).toBe('00000000-0000-4000-8000-000000000000');
  });

  it('keeps the documented non-security fallback for idempotency request IDs', () => {
    vi.stubGlobal('crypto', undefined);
    vi.spyOn(Math, 'random').mockReturnValue(0);

    expect(createRequestUuid()).toBe('00000000-0000-4000-8000-000000000000');
  });
});

describe('HTTP-safe SHA-256 verification', () => {
  it('computes standard SHA-256 vectors without Web Crypto', async () => {
    vi.stubGlobal('crypto', undefined);

    expect(await sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(await sha256Hex('你好，世界🌍')).toBe('169bff907bb53e1729d762bdd0a854735201cbeff533aa9712b97d93be364d85');
    expect(await sha256Hex('abc'.repeat(100))).toBe('d9f5aeb06abebb3be3f38adec9a2e3b94228d52193be923eb4e24c9b56ee0930');
  });

  it('matches Node SHA-256 across padding and block boundaries without Web Crypto', async () => {
    vi.stubGlobal('crypto', undefined);

    for (const length of [55, 56, 63, 64, 65]) {
      const input = 'x'.repeat(length);
      const oracle = createHash('sha256').update(input, 'utf8').digest('hex');
      expect(await sha256Hex(input), `length ${length}`).toBe(oracle);
    }
  });

  it('uses the pure implementation when subtle.digest throws', async () => {
    vi.stubGlobal('crypto', {
      randomUUID() {
        throw new Error('randomUUID unavailable');
      },
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(0);
        return bytes;
      },
      subtle: {
        digest() {
          throw new Error('subtle unavailable');
        },
      },
    });

    expect(createSecureUuid()).toBe('00000000-0000-4000-8000-000000000000');
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('verifies Unicode and multi-block chunks over HTTP and rejects a bad digest', async () => {
    vi.stubGlobal('crypto', undefined);
    const unicode = '你好，世界🌍';
    expect(await verifyModelTextChunk({
      start: '0',
      end: String(unicode.length),
      text: unicode,
      digest: { algorithm: 'sha256', value: '169bff907bb53e1729d762bdd0a854735201cbeff533aa9712b97d93be364d85' },
    })).toBe(true);

    const multiBlock = 'abc'.repeat(100);
    const multiBlockChunk = {
      start: '0',
      end: String(multiBlock.length),
      text: multiBlock,
      digest: { algorithm: 'sha256' as const, value: 'd9f5aeb06abebb3be3f38adec9a2e3b94228d52193be923eb4e24c9b56ee0930' },
    };
    expect(await verifyModelTextChunk(multiBlockChunk)).toBe(true);
    expect(await verifyModelTextChunk({
      ...multiBlockChunk,
      digest: { ...multiBlockChunk.digest, value: '0'.repeat(64) },
    })).toBe(false);
  });
});

describe('classic plugin UI crypto bridge', () => {
  it('exposes secure UUID generation without randomUUID and keeps the probe handshake listener', () => {
    const script = readFileSync(new URL('../../public/pico-plugin-ui-bridge.js', import.meta.url), 'utf8');
    const messageListeners: Array<(event: unknown) => void> = [];
    const posted: unknown[] = [];
    const parent = { postMessage: (message: unknown) => posted.push(message) };
    const cryptoApi = {
      getRandomValues(bytes: Uint8Array) {
        bytes.fill(0);
        return bytes;
      },
    };
    const fakeWindow = {
      parent,
      crypto: cryptoApi,
      isSecureContext: false,
      addEventListener(type: string, listener: (event: unknown) => void) {
        if (type === 'message') messageListeners.push(listener);
      },
    } as {
      parent: typeof parent;
      crypto: typeof cryptoApi;
      isSecureContext: boolean;
      addEventListener: (type: string, listener: (event: unknown) => void) => void;
      picoPluginUiBridge?: { createSecureUuid: () => string };
    };

    runInNewContext(script, {
      window: fakeWindow,
      document: { addEventListener() {} },
      crypto: cryptoApi,
    });

    expect(fakeWindow.picoPluginUiBridge?.createSecureUuid()).toBe('00000000-0000-4000-8000-000000000000');
    expect(messageListeners).toHaveLength(1);
    messageListeners[0]!({
      source: parent,
      data: { type: 'pico:plugin-ui:probe', protocolVersion: 1, probeId: 'probe-http' },
      ports: [],
    });
    expect(posted).toContainEqual({
      type: 'pico:plugin-ui:probe-ack',
      protocolVersion: 1,
      probeId: 'probe-http',
      capabilities: {
        secureContext: false,
        randomUUID: false,
        resizeObserver: false,
        messageChannel: false,
      },
    });
  });
});
