(() => {
  function createSecureUuid() {
    const cryptoApi = window.crypto;
    if (typeof cryptoApi?.randomUUID === 'function') {
      try {
        return cryptoApi.randomUUID();
      } catch {
        // Use cryptographically secure random bytes if this context rejects randomUUID.
      }
    }
    if (typeof cryptoApi?.getRandomValues !== 'function') {
      throw new Error('Secure random values are unavailable');
    }
    const bytes = new Uint8Array(16);
    try {
      cryptoApi.getRandomValues(bytes);
    } catch {
      throw new Error('Secure random values are unavailable');
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  window.picoPluginUiBridge = Object.freeze({ createSecureUuid });

  const reportRuntimeError = (kind) => {
    window.parent.postMessage({ type: 'pico:plugin-ui:runtime-error', kind }, '*');
  };

  window.addEventListener(
    'error',
    (event) => {
      reportRuntimeError(event instanceof ErrorEvent ? 'script-error' : 'resource-error');
    },
    true,
  );
  window.addEventListener('unhandledrejection', () => reportRuntimeError('unhandled-rejection'));
  document.addEventListener('securitypolicyviolation', () => reportRuntimeError('csp-violation'));

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (
      event.source !== window.parent ||
      !message ||
      typeof message !== 'object'
    ) {
      return;
    }
    if (
      message.type === 'pico:plugin-ui:probe' &&
      message.protocolVersion === 1 &&
      typeof message.probeId === 'string'
    ) {
      window.parent.postMessage(
        {
          type: 'pico:plugin-ui:probe-ack',
          protocolVersion: 1,
          probeId: message.probeId,
          capabilities: {
            secureContext: window.isSecureContext,
            randomUUID: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function',
            resizeObserver: typeof ResizeObserver === 'function',
            messageChannel: typeof MessageChannel === 'function',
          },
        },
        '*',
      );
      return;
    }
    if (
      message.type === 'pico:plugin-ui:init' &&
      message.protocolVersion === 1 &&
      typeof message.attemptId === 'string' &&
      event.ports.length === 1
    ) {
      try {
        event.ports[0].postMessage({
          type: 'pico:plugin-ui:bridge-init-ack',
          attemptId: message.attemptId,
        });
      } catch {
        // The host timeout will report that the transferred initialization was not acknowledged.
      }
    }
  });
})();
