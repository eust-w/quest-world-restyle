// WebXR emulation for desktop testing (open the page with ?emulate).
// Uses Meta's Immersive Web Emulation Runtime with its Quest 2 profile, plus the
// Synthetic Environment Module: a captured room that is drawn as fake passthrough
// and reported through plane / mesh detection, like a room from Space Setup.
// Needs the dev dependencies (`npm install`); never loaded on a real headset.

import { XRDevice, metaQuest2 } from 'iwer';
import { SyntheticEnvironmentModule } from '@iwer/sem';

export async function installEmulator(room = 'living_room') {
  const device = new XRDevice(metaQuest2, { stereoEnabled: false });
  device.installRuntime({ forceInstall: true }); // desktop Chrome has its own (deviceless) navigator.xr
  device.installSEM(SyntheticEnvironmentModule);
  const res = await fetch(`/vendor/iwer-sem/captures/${room}.json`);
  if (!res.ok) throw new Error(`emulator room "${room}" not found`);
  device.sem.loadEnvironment(await res.json());
  return device;
}
