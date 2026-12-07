// Minimal PlayCanvas app on its WebGL 2 device (tools/size.ts), made directly.
import { WebglGraphicsDevice } from 'playcanvas';
import { fail, runPlayCanvas } from './playcanvas-scene.ts';

try { runPlayCanvas(new WebglGraphicsDevice(document.querySelector('canvas')!, { antialias: true })); } catch (e) { fail(e); }
