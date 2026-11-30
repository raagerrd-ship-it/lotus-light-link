export const hasNobleLoaded = () => false; export const noble = null;
export const SERVICE_UUID = 'fff0', CHAR_UUID = 'fff3', BLE_BUILD_TAG = 'stub';
export function getDevice() { return {}; } export function setDevice() {}
export const bleStats = new Proxy({}, { get: (o, k) => (k in o ? o[k] : 0), set: (o, k, v) => { o[k] = v; return true; } });
