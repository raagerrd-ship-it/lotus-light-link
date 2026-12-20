/**
 * ble-driver — portabel BLE-lampdriver (BLEDOM/ELK-klass) för Node + noble.
 *
 * Fristående: inga imports utanför denna mapp. Den här filen samlar mappens funktioner för ett annat projekt
 * (se README.md och INTEGRATION.md). Lotus-motorn importerar filerna direkt och via ../ble/index.ts.
 * 12-20: skalet createLampDriver() är borta (anropades aldrig); använd funktionerna nedan direkt.
 */

export type { LampDevice } from './device-config.js';
export { setLogger } from './log.js';

export type { PiCharacteristic, ConnectedDevice } from './types.js';
export { bleStats, BLE_BUILD_TAG, SERVICE_UUID, CHAR_UUID, getDevice, setDevice, noble, hasNobleLoaded } from './state.js';
export {
  sendToBLE, clearQueuedWrite, flushQueuedWriteNow, hasQueuedWrite, setIdleColor, resetLastSent, setDimmingGamma, getDimmingGamma,
  getSlotLeaseMs, setSlotLeaseMs, startKeepAlive, stopKeepAlive, sendPower,
} from './protocol.js';
export {
  connectHardcoded, disconnectHardcoded, getHardcodedConnected,
  getLastDisconnectReason,
  forceCleanupStalePeripheral, scheduleAutoReconnect, triggerIdleDisconnect,
  requestAutoReconnect, cancelAutoReconnect,
  setEngineBleCallbacks, setRestartHook,
} from './connect.js';
export { HARDCODED_DEVICE, matchesHardcoded, setDeviceConfig } from './device-config.js';
export { waitForConnectCooldown, setChurnHook } from './connect-throttle.js';

export { isHci0Up } from './adapter-hci-check.js';
export { getOutstandingPackets, isControllerDrainAttached, getAttachedHandle, attachControllerDrain, detachControllerDrain } from './controllerDrain.js';
export { getNoble, getNobleAsync } from './noble-singleton.js';
