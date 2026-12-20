/**
 * BEGÄRAN TILL ROT-HJÄLPARNA (2026-12-20: en väg, förr samma rader på tre ställen i connect.ts och protocol.ts).
 * Motorn kan inte köra sudo. Den skriver en begäran-fil i datakatalogen, och en systemd path-enhet startar rot-tjänsten:
 *   ble-drop.req   → lotus-ble-drop.service: river en halvöppen ACL-länk mot lampans MAC.
 *   ble-prime.req  → lotus-ble-prime.service: stop → lotus-ble-prime.sh → start (hjälparen har 120 s cooldown).
 * Filens innehåll är lampans MAC och en radbrytning. Kastar om filen inte går att skriva: anroparen loggar.
 */
import { writeFile } from 'node:fs/promises';

export async function skrivBegaran(namn: 'ble-drop' | 'ble-prime', mac: string): Promise<void> {
  const dir = process.env.PCC_DATA_DIR || '/var/lib/pi-control-center/apps/lotus-light';
  await writeFile(`${dir}/${namn}.req`, `${mac}\n`, 'utf8');
}
