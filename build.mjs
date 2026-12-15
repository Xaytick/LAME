// LAME 资源构建：把 node_modules 里的前端依赖 + 应用自身代码打成 webview 可直接
// <script> 加载的 iife bundle，并把 CodeMirror / KaTeX 的静态资源拷进 src/lib。
//
// 默认全量压缩且不嵌 inline sourcemap（大幅压缩启动体积）；
// 本地调试如需 sourcemap 与未压缩代码，可传 FM_DEV=1 node build.mjs。
import { build } from 'esbuild';
import { cp, mkdir, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(root, 'src');
const lib = path.join(src, 'lib');
const nm = path.join(root, 'node_modules');

const isDev = process.env.FM_DEV === '1';
const minify = isDev ? process.env.FM_MINIFY === '1' : process.env.FM_MINIFY !== '0';
const sourcemap = isDev ? 'inline' : false;

const copy = async (from, to) => {
  if (!existsSync(from)) throw new Error(`缺少依赖资源：${from}（先跑 npm install）`);
  await mkdir(path.dirname(to), { recursive: true });
  await cp(from, to, { recursive: true });
};

const fmtSize = async (filePath) => {
  const { size } = await stat(filePath);
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(2)} MB`;
  return `${(size / 1024).toFixed(1)} KB`;
};

const commonOpts = {
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify,
  sourcemap,
  legalComments: 'none',
  logLevel: 'warning',
};

async function main() {
  if (!existsSync(nm)) throw new Error('node_modules 不存在，请先执行 npm install');
  await mkdir(lib, { recursive: true });

  const unifiedOut = path.join(lib, 'unified-bundle.js');
  const cm6Out = path.join(lib, 'cm6-bundle.js');
  const appOut = path.join(lib, 'app-bundle.js');
  const mermaidOut = path.join(lib, 'mermaid-bundle.js');
  const html2canvasOut = path.join(lib, 'html2canvas-bundle.js');
  const stylesOut = path.join(lib, 'styles.css');

  await Promise.all([
    // 1) unified 渲染管线（单一真相源 src/unified-renderer.js → 全局 UnifiedRenderer）
    build({
      ...commonOpts,
      entryPoints: [path.join(src, 'unified-renderer.js')],
      outfile: unifiedOut,
      globalName: 'UnifiedRenderer',
    }),

    // 1b) CodeMirror 6（纯 ESM → iife，导出 window.CM6）
    build({
      ...commonOpts,
      entryPoints: [path.join(src, 'cm6-vendor.js')],
      outfile: cm6Out,
      globalName: 'CM6',
    }),

    // 2) 应用主程序（精简冷启动：仅含 35 语言 highlight.js/lib/core，不含 mermaid/html2canvas/jsPDF）
    build({
      ...commonOpts,
      entryPoints: [path.join(src, 'app/main.js')],
      outfile: appOut,
    }),

    // 2b) 按需懒加载：Mermaid 图表引擎（仅含 Mermaid 代码块时注入）
    build({
      ...commonOpts,
      stdin: {
        contents: `import mermaid from 'mermaid';\nwindow.__LAME_MERMAID__ = mermaid;\nwindow.mermaid = mermaid;\n`,
        resolveDir: root,
        loader: 'js',
      },
      outfile: mermaidOut,
    }),

    // 2c) 按需懒加载：html2canvas（仅导出长图 PNG 时注入）
    build({
      ...commonOpts,
      stdin: {
        contents: `import html2canvas from 'html2canvas';\nwindow.__LAME_HTML2CANVAS__ = html2canvas;\nwindow.html2canvas = html2canvas;\n`,
        resolveDir: root,
        loader: 'js',
      },
      outfile: html2canvasOut,
    }),

    // 2d) 应用样式表（src/styles/index.css 展平打包为单文件，无 @import 残留）
    build({
      entryPoints: [path.join(src, 'styles/index.css')],
      outfile: stylesOut,
      bundle: true,
      minify,
      sourcemap,
      legalComments: 'none',
      external: ['*.woff2', '*.woff', '*.ttf'],
      logLevel: 'warning',
    }),
  ]);

  console.log(`✓ lib/unified-bundle.js (${await fmtSize(unifiedOut)})`);
  console.log(`✓ lib/cm6-bundle.js (${await fmtSize(cm6Out)})`);
  console.log(`✓ lib/app-bundle.js (${await fmtSize(appOut)})`);
  console.log(`✓ lib/mermaid-bundle.js [lazy] (${await fmtSize(mermaidOut)})`);
  console.log(`✓ lib/html2canvas-bundle.js [lazy] (${await fmtSize(html2canvasOut)})`);
  console.log(`✓ lib/styles.css (${await fmtSize(stylesOut)})`);

  // 3) KaTeX（js + 样式 + 字体目录）
  const katex = path.join(nm, 'katex/dist');
  await copy(path.join(katex, 'katex.min.js'), path.join(lib, 'katex/katex.min.js'));
  await copy(path.join(katex, 'katex.min.css'), path.join(lib, 'katex/katex.min.css'));
  await copy(path.join(katex, 'fonts'), path.join(lib, 'katex/fonts'));
  await copy(path.join(katex, 'contrib/auto-render.min.js'), path.join(lib, 'katex/auto-render.min.js'));
  console.log('✓ lib/katex/');

  // 4) 代码高亮主题（亮/暗各一份）
  await copy(path.join(nm, 'highlight.js/styles/github.css'), path.join(lib, 'hljs-github.css'));
  await copy(path.join(nm, 'highlight.js/styles/github-dark.css'), path.join(lib, 'hljs-github-dark.css'));
  console.log('✓ lib/hljs-*.css');

  console.log(`\n构建完成：src/lib 已就绪（${isDev ? 'DEV' : 'RELEASE'}）`);
}

main().catch((e) => {
  console.error('构建失败：', e.message);
  process.exit(1);
});
