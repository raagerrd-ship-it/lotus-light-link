export function setEngineBleCallbacks() {} export function setRestartHook() {} export function getLastDisconnectReason() { return ''; }
export function requestAutoReconnect() {} export function cancelAutoReconnect() {} export function scheduleAutoReconnect() {}
export function getHardcodedConnected() { return { connected: true, name: 'stub', mac: '00' }; }
export async function disconnectHardcoded() { return { disconnected: true }; } export async function triggerIdleDisconnect() {}
export async function forceCleanupStalePeripheral() {} export async function connectHardcoded() { return { connected: true, durationMs: 0 }; }
export async function scanForDevices() { return []; }
