// Minimal three.js app on WebGLRenderer (tools/size.ts), from 'three'.
import {
  Color, DirectionalLight, HemisphereLight, Mesh, MeshStandardMaterial, NeutralToneMapping, PerspectiveCamera, PlaneGeometry, Scene,
  SphereGeometry, WebGLRenderer,
} from 'three';
import { fail, state, wanted } from './common.ts';
import { runThree } from './three-scene.ts';

state.backend = 'webgl2';
if (wanted !== 'webgl2') fail(new Error('three-webgl runs on WebGL 2 only'));
else runThree({ Scene, PerspectiveCamera, Mesh, SphereGeometry, PlaneGeometry, MeshStandardMaterial, Color, DirectionalLight, HemisphereLight, NeutralToneMapping }, new WebGLRenderer({ canvas: document.querySelector('canvas')!, antialias: true }));
