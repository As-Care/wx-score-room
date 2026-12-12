const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');

const admin = resolve(__dirname, '../packages/admin');
const adminRequire = createRequire(resolve(admin, 'package.json'));
const { parse, compileScript } = adminRequire('vue/compiler-sfc');
const { createSSRApp } = adminRequire('vue');
const { renderToString } = adminRequire('vue/server-renderer');
const { transformSync } = createRequire(resolve(__dirname, '../packages/server/package.json'))('esbuild');

function compile(path, ssr = false) {
  const filename = resolve(admin, 'src', path);
  const { descriptor, errors } = parse(readFileSync(filename, 'utf8'), { filename });
  assert.deepEqual(errors, []);
  return compileScript(descriptor, { id: 'test', inlineTemplate: true, templateOptions: { ssr } }).content;
}

test('后台各路由按需导入模板中的 Arco 组件和图标', () => {
  for (const name of readdirSync(resolve(admin, 'src/views')).filter(f => f.endsWith('.vue'))) {
    assert.doesNotMatch(compile('views/' + name), /_resolveComponent\("(a-|icon-|Icon)/, name);
  }
});

test('后台 7 日双轴图在全零和不同量级下都渲染完整日期、明细和折线', async () => {
  const code = transformSync(compile('components/ActivityChart.vue', true), { format: 'cjs' }).code;
  const mod = { exports: {} };
  new Function('module', 'require', code)(mod, adminRequire);
  for (const max of [0, 12345]) {
    const days = Array.from({ length: 7 }, (_, i) => ({
      day: '2026-12-0' + (i + 1), label: '12-0' + (i + 1),
      rooms: max ? i : 0, transactions: i === 6 ? max : 0
    }));
    const html = await renderToString(createSSRApp(mod.exports.default, { days }));
    assert.doesNotMatch(html, /NaN|Infinity/);
    assert.match(html, /<polyline points="[^"]+,[^"]+"/);
    assert.equal((html.match(/class="date"/g) || []).length, 7);
    assert.equal((html.match(/class="bar green"/g) || []).length, 7);
    for (const d of days) assert.ok(html.includes(d.day + '，新建房间 ' + d.rooms + ' 个，记账 ' + d.transactions + ' 笔'));
  }
});
