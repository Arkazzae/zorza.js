// Minimal Babylon.js app on Engine, WebGL 2 (tools/size.ts).
import { Engine } from '@babylonjs/core/Engines/engine.js';
import { fail } from './common.ts';
import { runBabylon } from './babylon-scene.ts';

try { runBabylon(new Engine(document.querySelector('canvas')!, true)); } catch (e) { fail(e); }
