// Rows and columns (src/ui/layout.ts): boxes as plain data with hand-worked numbers, then 2D sprites, text and groups
// on both fake backends. Text sizes follow the test rasterizer (test/2d/text-fixtures.ts): at 16 units a letter other
// than "i" advances 8 and a line is 16 high.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeLayout, createLayout, layoutColumn, layoutNode, layoutRow, spriteNode, textNode, type LayoutBox, type LayoutNode,
} from '../../src/ui/layout.ts';
import { fakeRasterizer, textEngine } from '../2d/text-fixtures.ts';

const rect = (node: LayoutNode): number[] => [node.box.x, node.box.y, node.box.width, node.box.height];
const leaf = (width: number, height: number) => layoutNode({ width, height });

test('layout: padding, gaps, alignment and hidden items give the expected boxes', () => {
  const a = leaf(40, 10), b = leaf(20, 30), hidden = layoutNode({ width: 500, height: 500, hidden: true });
  const row = layoutRow({ gap: 4, align: 'center' }, [a, hidden, b]);
  const c = layoutNode({ height: 12 });
  const root = layoutColumn({ padding: 5, gap: 2, align: 'stretch' }, [row, c]);
  computeLayout(root, { x: 0, y: 0, width: 200, height: 100 }, { alignX: 'center', alignY: 'end' });
  // The row is 40 + 4 + 20 by 30; the column 64 + 10 by 30 + 2 + 12 + 10.
  assert.deepEqual(rect(root), [63, 46, 74, 54]);
  assert.deepEqual(rect(row), [68, 51, 64, 30]);
  assert.deepEqual(rect(a), [68, 61, 40, 10]);
  assert.deepEqual(rect(b), [112, 51, 20, 30]);
  assert.deepEqual(rect(c), [68, 83, 64, 12]);
  const d = leaf(10, 10), wide = layoutRow({ width: 100, justify: 'end', align: 'end', height: 30 }, [d]);
  computeLayout(wide, { x: 10, y: 20, width: 0, height: 0 });
  assert.deepEqual(rect(d), [100, 40, 10, 10]);
});

test('layout: bad trees are refused', () => {
  const area = { width: 10, height: 10 };
  const shared = leaf(1, 1);
  assert.throws(() => createLayout(layoutRow({}, [shared, shared]), area), /appears twice/);
  assert.throws(() => createLayout(layoutRow({ gap: -1 }, []), area), /gap/);
  assert.throws(() => createLayout(layoutRow({ padding: NaN }, []), area), /padding/);
  assert.throws(() => createLayout(layoutNode({ align: 'left' as never }), area), /align/);
  assert.throws(() => createLayout(leaf(1, 1), { width: -1, height: 0 }), /area width/);
  assert.throws(() => createLayout(layoutNode({ measure: () => ({ width: Infinity, height: 1 }) }), area).update(), /measured width/);
  assert.throws(() => createLayout(leaf(1, 1), area).setText(leaf(1, 1), 'x'), /textNode/);
});

const overlap = (p: LayoutBox, q: LayoutBox): boolean =>
  p.x < q.x + q.width && q.x < p.x + p.width && p.y < q.y + q.height && q.y < p.y + p.height;

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`layout (${backend}): sprites, text and groups follow a rotation, a longer label and a hidden row`, async () => {
    const rig = await textEngine(backend);
    const { engine } = rig;
    const font = engine.createFont({ family: 'serif', rasterizer: fakeRasterizer() });
    const scene = engine.createScene({ spriteCapacity: 8, textCapacity: 4, glyphCapacity: 64 });
    const white = engine.createTexture({ width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255]) });
    const group = scene.addGroup();
    const icon = group.addSprite({ texture: white, width: 20, height: 20, anchor: 0.5 });
    const label = group.addText({ font, text: 'ab', size: 16 });
    const other = scene.addText({ font, text: 'abcd', size: 16 });
    const button = layoutRow({ padding: 4, gap: 6, group, align: 'center' }, [spriteNode(icon), textNode(label)]);
    const second = textNode(other);
    let computed = 0;
    const counting = layoutNode({ measure: () => { computed++; return { width: 0, height: 0 }; } });
    const layout = createLayout(layoutColumn({ gap: 8, align: 'center' }, [button, second, counting]),
      { width: 640, height: 360, alignX: 'center', alignY: 'center' });
    assert.equal(layout.update(), true);
    // 4 + 20 + 6 + 16 + 4 = 50 wide, 28 high; the column is 50 by 28 + 8 + 16 + 8 + 0 = 60.
    assert.deepEqual(rect(button), [295, 150, 50, 28]);
    assert.deepEqual([group.x, group.y], [295, 150]);
    assert.deepEqual([icon.x, icon.y], [14, 14]);
    assert.deepEqual([label.x, label.y], [30, 6]);
    assert.deepEqual(rect(second), [304, 186, 32, 16]);
    assert.equal(computed, 1);
    assert.equal(layout.update(), false);
    layout.resize(640, 360);
    layout.setText(button.children![1], 'ab');
    layout.setHidden(second, false);
    assert.equal(layout.update(), false, 'nothing changed');
    assert.equal(computed, 1);

    layout.resize(360, 640);
    assert.equal(layout.update(), true);
    assert.deepEqual(rect(button), [155, 290, 50, 28]);

    layout.setText(button.children![1], 'a much longer label');
    assert.equal(layout.update(), true);
    // "a much longer label": 3 spaces of 4 and 16 letters of 8 make 140; the button grows to 4 + 20 + 6 + 140 + 4.
    assert.equal(button.box.width, 174);
    assert.deepEqual(rect(button), [93, 290, 174, 28]);
    assert.equal(overlap(button.box, second.box), false);
    assert.equal(overlap(button.children![0].box, button.children![1].box), false);
    engine.render(scene, engine.createCamera({ x: 180, y: 320 }));
    assert.equal(icon.x, 14);

    layout.setHidden(button, true);
    assert.equal(layout.update(), true);
    assert.equal(group.visible, false);
    assert.deepEqual(rect(second), [164, 308, 32, 16]);
    layout.setHidden(button, false);
    layout.update();
    assert.equal(group.visible, true);
    assert.equal(computed, 5);
    rig.destroy();
  });
}
