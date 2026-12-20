/**
 * BLE shared types and interfaces.
 */

export interface PiCharacteristic {
  writeAsync(data: Buffer, withoutResponse: boolean): Promise<void>;
  /** noble:s callback-variant (protocol.ts drainQueuedWrite, 10-18: skräpfri skrivning utan promise). */
  write(data: Buffer, withoutResponse: boolean, callback?: (error?: any) => void): void;
}

/** Connected device state */
export interface ConnectedDevice {
  peripheral: any;
  characteristic: PiCharacteristic;
  name: string;
  id: string;
}
