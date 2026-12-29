import { createPath2D, type PathGeometry2D, type PathStyle2D } from '../../../src/2d/vector-paths.ts';

const body = [16,16, 144,16, 144,48, 112,48, 112,112, 16,112];
const hole = [32,32, 64,32, 64,64, 32,64];
const frame = [176,16, 272,16, 272,112, 176,112];
const solid = { fill:[0,1,1,1] } as const;
const line = { stroke:{ width:8, color:[1,1,0,1] } } as const;
const curve = { fill:[1,0,1,1] } as const;
// Pixi interpolates this ramp in sRGB. Match its 256 texel centers
// with piecewise linear-light stops in Zorza.
function ramp(): PathStyle2D {
  // Both renderers sample a browser-generated sRGB gradient. Do not read
  // Pixi's output. Node geometry tests have no Canvas and use ideal values.
  // On the CPU: an accelerated canvas reads as zeros under Chrome's Vulkan flags, and the ramp would be black.
  const ctx = typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  if (ctx) {
    ctx.canvas.width = 256;
    ctx.canvas.height = 1;
    const gradient = ctx.createLinearGradient(0,0,256,0);
    gradient.addColorStop(0,'black');
    gradient.addColorStop(1,'white');
    ctx.fillStyle = gradient;
    ctx.fillRect(0,0,256,1);
  }
  const bytes = ctx?.getImageData(0,0,256,1).data;
  return { fill: { start:[16,144], end:[272,144],
  stops:Array.from({length:256}, (_,i) => {
    const t = (bytes?.[4*i] ?? i)/255, x = t <= 0.04045 ? t/12.92 : ((t+0.055)/1.055)**2.4;
    return [(i+0.5)/256,[x,x,x,1]];
  }) } };
}
const strip = [16,144, 272,144, 272,192, 16,192];
interface Commands {
  moveTo(x: number,y: number): this;
  quadraticCurveTo(cx: number,cy: number,x: number,y: number,smoothness?:number): this;
  bezierCurveTo(ax: number,ay: number,bx: number,by: number,x: number,y: number,smoothness?:number): this;
  closePath(): this;
}
function drawCurve<T extends Commands>(p: T, alternate: boolean) {
  return p.moveTo(304,112).quadraticCurveTo(352,alternate ? 16 : 48,400,112,0.995)
    .bezierCurveTo(400,192,304,192,304,112,0.995).closePath();
}

export function vectorFixture() {
  let alternate = false;
  const shape = createPath2D(0.005);
  const items = [
    createPath2D().poly(body).poly(hole).tessellate(solid),
    createPath2D().poly(frame).tessellate(line),
    createPath2D().poly(strip).tessellate(ramp()),
    drawCurve(shape,false).tessellate(curve),
  ];
  // Reserve only the maximum used stream lengths. Never reuse this probe
  // for drawing. Every edit rebuilds the path through the same methods.
  const probe = drawCurve(createPath2D(0.005),true).tessellate(curve);
  return {
    items,
    capacity: {
      xy: Math.max(items[3].positions.length,probe.positions.length),
      indices: Math.max(items[3].indices.length,probe.indices.length),
    },
    draw(edit: boolean, update: (data: PathGeometry2D) => void, render: () => void) {
      if (edit) update(drawCurve(shape.clear(),alternate = !alternate).tessellate(curve));
      render();
    },
  };
}

export async function pixiFixture() {
  const path = './pixi.min.mjs';
  const P = await import(path);
  if (P.VERSION !== '8.23.0') throw new Error('Expected PixiJS 8.23.0');
  const stage = new P.Container(), draw = () => stage.addChild(new P.Graphics());
  const gradient = new P.FillGradient({ type:'linear', textureSpace:'local',
    start:{x:0,y:0}, end:{x:1,y:0}, colorStops:[{offset:0,color:0}, {offset:1,color:0xffffff}] });
  draw().poly(body).fill(0x00ffff).poly(hole).cut();
  draw().poly(frame).stroke({color:0xffff00,width:8,join:'miter',cap:'butt',miterLimit:4});
  draw().poly(strip).fill(gradient);
  const shape = draw();
  let alternate = false;
  drawCurve(shape,false).fill(0xff00ff);
  return {
    stage,
    draw(edit: boolean, render: () => void) {
      if (edit) drawCurve(shape.clear(),alternate = !alternate).fill(0xff00ff);
      render();
    },
    close() {
      stage.destroy({children:true});
      gradient.destroy();
    },
  };
}
