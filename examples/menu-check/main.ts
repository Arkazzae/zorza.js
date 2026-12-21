// The zorzajs/ui entry on a real canvas: a menu drawn in 2D, laid out again on a viewport rotation and a language
// change, driven by synthetic keyboard and mouse events through the input module. ?backend=webgpu|webgl2.
import { createEngine2D, type BackendPreference } from '../../src/2d/index.ts';
import { createActionMap, createInput } from '../../src/input/index.ts';
import { createLocale, createMenu, type LayoutBox } from '../../src/ui/index.ts';
import { check, finishChecks, harness } from '../lifecycle/harness.ts';

const canvas = document.querySelector('canvas')!;
const backend = (new URLSearchParams(location.search).get('backend') ?? 'webgpu') as BackendPreference;
const ids = ['resume', 'volume', 'language'];

const overlap = (a: LayoutBox, b: LayoutBox): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

async function main(): Promise<void> {
  const engine = await createEngine2D(canvas, {
    backend, text: true, renderTargets: true, onError: message => { throw new Error(message); },
  });
  let width = 640, height = 360;
  const camera = engine.createCamera();
  const scene = engine.createScene({ spriteCapacity: 8, textCapacity: 3, glyphCapacity: 256 });
  const font = engine.createFont({ family: 'sans-serif' });
  const texture = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });
  // The synthetic presses carry no user activation, which a focus() call would need in a sandboxed frame.
  const input = createInput({ element: canvas, focusOnPointerDown: false });
  const map = createActionMap(input);
  const walk = map.action('walk', { context: map.context('gameplay'), bindings: ['KeyW', 'ArrowUp'] });
  const locale = createLocale({
    catalogues: {
      pl: { resume: 'Graj', volume: 'Głośność', language: 'Język', keys: { one: '{count} klucz', few: '{count} klucze', many: '{count} kluczy', other: '{count} klucza' } },
      en: { resume: 'Play and carry on from the last save', volume: 'Volume', language: 'Language', keys: { one: '{count} key', other: '{count} keys' } },
    },
    locale: 'pl',
  });
  const tags = ['pl', 'en'];
  const menu = createMenu({
    actions: map, locale,
    items: [
      { kind: 'button', id: 'resume', label: { key: 'resume' }, onPress: () => menu.close() },
      { kind: 'slider', id: 'volume', label: { key: 'volume' }, min: 0, max: 10, step: 1, value: 5 },
      { kind: 'choice', id: 'language', label: { key: 'language' }, options: ['Polski', 'English'], onChange: i => locale.set(tags[i]) },
    ],
    view: { scene, font, texture, width, height, size: 18, itemWidth: 260 },
  });

  function resize(w: number, h: number): void {
    width = w;
    height = h;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    engine.resize(w, h, 1);
    camera.setView(w / 2, h / 2, 1);
    menu.resize(w, h);
  }
  function frame(): void {
    input.beginFrame(performance.now());
    menu.update();
    engine.render(scene, camera);
  }
  const key = (code: string, hold = false): void => {
    window.dispatchEvent(new KeyboardEvent('keydown', { code, key: code, bubbles: true }));
    frame();
    if (hold) return;
    window.dispatchEvent(new KeyboardEvent('keyup', { code, key: code, bubbles: true }));
    frame();
  };
  const click = (box: LayoutBox): void => {
    const rect = canvas.getBoundingClientRect();
    for (const type of ['pointerdown', 'pointerup']) {
      canvas.dispatchEvent(new PointerEvent(type, {
        pointerId: 1, pointerType: 'mouse', isPrimary: true, bubbles: true, button: 0, buttons: type === 'pointerup' ? 0 : 1,
        clientX: rect.left + box.x + box.width * 0.75, clientY: rect.top + box.y + box.height / 2,
      }));
    }
    frame();
  };
  /** The colour a few pixels inside the top-left corner of an item, where no glyph reaches. */
  async function corner(id: string): Promise<number[]> {
    const box = menu.box(id), pixels = await engine.capture(scene, camera, { width, height });
    const at = 4 * (Math.round(box.y + 3) * width + Math.round(box.x + 3));
    return [pixels[at], pixels[at + 1], pixels[at + 2]];
  }
  const near = (a: number[], b: number[]): boolean => a.every((v, i) => Math.abs(v - b[i]) <= 3);
  const separate = (): boolean => !overlap(menu.box('resume'), menu.box('volume')) && !overlap(menu.box('volume'), menu.box('language'));
  const centred = (): boolean => ids.every(id => Math.abs(menu.box(id).x * 2 + menu.box(id).width - width) < 1);

  resize(width, height);
  await scene.ready;
  window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW', key: 'w' }));
  frame();
  check('gameplay reads the held key while the menu is closed', walk.held, {});
  menu.open();
  frame();
  check('the open menu takes the held key from gameplay', !walk.held, {});
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW', key: 'w' }));
  frame();
  check('the focused row is drawn in the focus colour and the others are not',
    near(await corner('resume'), [61, 99, 201]) && near(await corner('volume'), [35, 38, 46]),
    { resume: String(await corner('resume')), volume: String(await corner('volume')) });
  check('Polish labels and plurals', menu.text('resume') === 'Graj' &&
    [1, 2, 5, 12, 22].map(count => locale.t('keys', { count })).join() === '1 klucz,2 klucze,5 kluczy,12 kluczy,22 klucze', {});

  key('ArrowDown');
  key('ArrowRight');
  key('ArrowRight');
  check('the slider changes while gameplay stays still', menu.value('volume') === 7 && !walk.held, { volume: menu.value('volume') });
  key('ArrowDown');
  const narrow = menu.box('resume').width;
  key('ArrowRight');
  check('a language change keeps the focused item and widens the rows for the longer label',
    menu.focused === 'language' && locale.locale === 'en' && menu.box('resume').width > narrow && separate() && centred(),
    { focused: menu.focused, narrow, wide: menu.box('resume').width });

  resize(360, 640);
  frame();
  check('after a rotation the rows are centred, separate and focus is unchanged',
    centred() && separate() && menu.focused === 'language' && near(await corner('language'), [61, 99, 201]),
    { x: menu.box('language').x, width: menu.box('language').width });
  click(menu.box('language'));
  check('a click on the right half of the moved row goes on to the next option',
    locale.locale === 'pl' && menu.value('language') === 0, { locale: locale.locale });

  key('Escape', true);
  check('cancel restores the values and closes', !menu.isOpen && menu.value('volume') === 5 && menu.value('language') === 0,
    { volume: menu.value('volume') });
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Escape', key: 'Escape' }));
  frame();
  key('ArrowUp', true);
  check('gameplay input is back after closing', walk.held, {});
  window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ArrowUp', key: 'ArrowUp' }));
  frame();

  menu.open();
  frame();
  await new Promise(resolve => requestAnimationFrame(resolve));
  await new Promise(resolve => requestAnimationFrame(resolve));
  const { lateCompiles, gpuErrors } = engine.stats;
  check('no late compiles or GPU errors', lateCompiles === 0 && gpuErrors === 0, { lateCompiles, gpuErrors });
  harness.stats.backend = engine.backend;
  harness.stats.lateCompiles = lateCompiles;
  harness.stats.gpuErrors = gpuErrors;
  finishChecks();

  // From here the page is a menu to use by hand: M opens it again.
  const toggle = map.action('menu', { context: map.getContext('gameplay'), bindings: ['KeyM', 'PadStart'] });
  const tick = (): void => {
    harness.frame++;
    input.beginFrame(performance.now());
    if (toggle.pressed) menu.open();
    menu.update();
    engine.render(scene, camera);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

main().catch(error => { harness.error = String(error); });
