// Editor and docs live in the parent. Only the sandbox runs examples.
(() => {
  const get = id => document.getElementById(id);
  const code = get('code'), menu = get('example'), viewport = get('viewport');
  const dialog = document.querySelector('dialog'), query = get('query');
  const { examples, sections, snippets, ref, tags, chunks } = playground;
  const repo = 'https://github.com/Arkazzae/zorza.js/';
  let example = examples[0], language = 'js', generation = 0, compiler;
  const drafts = new Map();
  const original = () => example[language];
  const draftKey = () => (example.path || example.title) + '/' + language;

  function highlight() {
    const pattern = /\/\/[^\n]*|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`[^`]*`|\b(?:async|await|function|return|const|let|import|from|new|if|else|throw|for|of|true|false|number|string)\b|\b\d+(?:\.\d+)?\b/g;
    const source = code.value;
    const fragment = document.createDocumentFragment();
    let start = 0;
    for (const match of source.matchAll(pattern)) {
      fragment.append(source.slice(start, match.index));
      const word = document.createElement('span');
      word.textContent = match[0];
      word.className = /^\d/.test(match[0]) ? 'num' : /^[a-z]/.test(match[0]) ? 'key' : match[0].startsWith('//') ? 'comment' : 'str';
      fragment.append(word);
      start = match.index + match[0].length;
    }
    fragment.append(source.slice(start) + '\n');
    get('ink').replaceChildren(fragment);
    get('lines').textContent = source.split('\n').map((_, i) => i + 1).join('\n') + '\n';
    get('reset').disabled = source === original();
    scrollCode();
  }
  function scrollCode() {
    get('ink').scrollTop = get('lines').scrollTop = code.scrollTop;
    get('ink').scrollLeft = code.scrollLeft;
  }
  code.onscroll = scrollCode;
  code.oninput = () => {
    drafts.set(draftKey(), code.value);
    highlight();
    get('state').textContent = 'Changes pending';
  };
  function load() {
    code.value = drafts.get(draftKey()) ?? original();
    code.scrollTop = code.scrollLeft = 0;
    for (const id of ['js', 'ts']) get('lang-' + id).setAttribute('aria-pressed', String(id === language));
    highlight();
    get('guide').onclick = () => read(example.path || (example === examples[0] ? 'docs/reference/api/simple.md' : 'docs/guides/init.md'));
    get('guide').textContent = example.path ? 'Read in context' : 'Example guide';
    get('tip').textContent = example.path ? 'Guide fragment. Add the setup from its source before running.'
      : language === 'ts' ? 'TypeScript runs without type checking. Press Ctrl or ⌘ + Enter to run.'
        : 'Edit the code, then press Ctrl or ⌘ + Enter to run.';
  }

  // This function is serialized without any user strings. The message carries the program as data.
  function sandbox() {
    const nonce = document.currentScript.nonce;
    const send = (state, error) => parent.postMessage({ state, error }, '*');
    const fail = value => send('Error', String(value?.message || value));
    addEventListener('error', event => fail(event.message));
    addEventListener('unhandledrejection', event => fail(event.reason));
    console.error = (...args) => fail(args.join(' '));
    addEventListener('message', async event => {
      if (event.source !== parent) return;
      const { source, chunks, hint, canvas } = event.data;
      document.querySelector('canvas').id = canvas;
      document.querySelector('output').textContent = hint;
      const url = text => URL.createObjectURL(new Blob([text], { type: 'text/javascript' }));
      const imports = {};
      for (const [path, text] of Object.entries(chunks)) imports[path] = url(text);
      const map = document.createElement('script');
      map.type = 'importmap';
      map.nonce = nonce;
      map.textContent = JSON.stringify({ imports });
      document.head.append(map);
      try {
        await import(url(source));
        send('Running');
      } catch (error) { fail(error); }
    }, { once: true });
    send('Ready');
  }

  let program;
  function halt(state) {
    generation++;
    program = undefined;
    viewport.replaceChildren();
    get('stop').disabled = true;
    get('state').textContent = state;
    get('error').hidden = true;
  }
  function report(error) {
    get('state').textContent = 'Error';
    get('error').textContent = String(error);
    get('error').hidden = false;
  }
  async function transpile(text) {
    compiler ??= new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = 'typescript.js';
      script.onload = () => resolve(window.ts);
      script.onerror = () => { compiler = undefined; reject(new Error('Could not load typescript.js')); };
      document.head.append(script);
    });
    const ts = await compiler;
    const result = ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true },
      reportDiagnostics: true,
    });
    const error = result.diagnostics?.[0];
    if (error) {
      const line = error.file?.getLineAndCharacterOfPosition(error.start ?? 0).line ?? 0;
      throw new Error('Line ' + (line + 1) + ' · ' + ts.flattenDiagnosticMessageText(error.messageText, '\n'));
    }
    return result.outputText;
  }
  async function run() {
    halt('Starting…');
    const id = generation;
    const input = code.value;
    get('stop').disabled = false;
    try {
      const source = language === 'ts' ? await transpile(input) : input;
      if (id !== generation) return;
      const frame = document.createElement('iframe');
      frame.title = 'Zorza.js scene';
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.referrerPolicy = 'no-referrer';
      const nonce = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('');
      frame.srcdoc = `<!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' blob:; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
        <style nonce="${nonce}">body{margin:0;color:white;font:14px system-ui}canvas{display:block;width:100vw;height:100dvh}
          output:not(:empty){position:fixed;bottom:10px;left:10px;right:10px;background:#0b0f14dd;padding:8px;pointer-events:none}</style>
        <canvas tabindex="0" aria-label="Interactive example"></canvas><output></output>
        <script nonce="${nonce}">(${sandbox.toString()})()<\/script>`;
      // The starter guides use view, by selector or getElementById. The simple examples use canvas.
      const canvas = /#canvas\b|\bgetElementById\s*\(\s*['"`]canvas['"`]/.test(source) ? 'canvas' : 'view';
      program = { source, chunks, hint: example.hint ?? '', canvas };
      viewport.append(frame);
    } catch (error) {
      if (id === generation) { halt('Error'); report(error.message); }
    }
  }
  addEventListener('message', event => {
    if (!viewport.firstChild || event.source !== viewport.firstChild.contentWindow || event.origin !== 'null') return;
    const { state, error } = event.data ?? {};
    if (state === 'Ready' && program) {
      // A sandboxed frame has an opaque origin. Send only once, before the example starts.
      const pending = program;
      program = undefined;
      event.source.postMessage(pending, '*');
    }
    if (state === 'Running' && get('state').textContent === 'Starting…') get('state').textContent = state;
    if (state === 'Error' && typeof error === 'string') report(error);
  });

  function select(item) {
    example = item;
    load();
    if (item.path) halt('Snippet · setup required');
    else run();
  }
  examples.forEach((item, index) => menu.add(new Option(item.title, String(index))));
  menu.onchange = () => {
    if (menu.value === 'snippet') return;
    menu.querySelector('[value=snippet]')?.remove();
    select(examples[Number(menu.value)]);
  };
  for (const id of ['js', 'ts']) get('lang-' + id).onclick = () => {
    if (id === language) return;
    language = id;
    select(example);
  };
  get('run').onclick = run;
  get('stop').onclick = () => halt('Stopped');
  get('reset').onclick = () => { drafts.delete(draftKey()); select(example); };
  get('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(code.value);
    } catch {
      code.focus();
      code.select();
      if (!document.execCommand('copy')) { get('copy').textContent = 'Select & copy'; return; }
    }
    get('copy').textContent = 'Copied';
    setTimeout(() => { get('copy').textContent = 'Copy'; }, 1400);
  };

  const version = get('version'), reader = get('reader');
  version.add(new Option(ref === 'dev' ? 'Preview' : ref, ref));
  for (const tag of tags) if (tag !== ref) version.add(new Option(tag, tag));
  function edit(item) {
    menu.querySelector('[value=snippet]')?.remove();
    menu.add(new Option(item.title, 'snippet', false, true));
    dialog.close();
    select(item);
  }
  // Only render text and code from the checkout. The Markdown never becomes executable HTML.
  let pages;
  async function read(path) {
    if (!dialog.open) dialog.showModal();
    version.value = ref;
    query.disabled = false;
    get('results').hidden = true;
    reader.hidden = false;
    reader.textContent = 'Opening guide…';
    pages ??= new Promise(resolve => {
      const script = document.createElement('script');
      script.src = 'pages.js';
      script.onload = () => resolve(window.guidePages);
      script.onerror = () => resolve({});
      document.head.append(script);
    });
    const [file, line] = path.split('#L');
    const source = (await pages)[file];
    if (!source) { reader.textContent = 'Could not load the guide. Check that pages.js is beside index.html.'; return; }
    reader.replaceChildren();
    function add(tag, text, parent = reader) {
      const el = document.createElement(tag);
      el.textContent = text;
      parent.append(el);
      return el;
    }
    add('button', '← Results').onclick = results;
    if (ref !== 'dev') {
      const github = add('a', 'View on GitHub ↗');
      github.href = repo + 'blob/' + ref + '/' + path;
      github.target = '_blank';
      github.rel = 'noopener';
    }
    const clean = text => text.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replaceAll('**', '').replaceAll('`', '');
    const lines = source.split('\n');
    let target;
    for (let i = 0; i < lines.length; i++) {
      const start = i + 1, text = lines[i];
      if (!text.trim()) continue;
      if (text.startsWith('```')) {
        const block = [];
        while (++i < lines.length && !lines[i].startsWith('```')) block.push(lines[i]);
        const item = snippets.find(s => s.path === file + '#L' + start);
        const pre = add('pre', item ? item[language] : block.join('\n'));
        if (item) {
          let lang = language;
          const toggle = add('button', lang === 'js' ? 'Show TS' : 'Show JS');
          toggle.onclick = () => {
            lang = lang === 'js' ? 'ts' : 'js';
            pre.textContent = item[lang];
            toggle.textContent = lang === 'js' ? 'Show TS' : 'Show JS';
          };
          add('button', 'Edit snippet').onclick = () => { language = lang; edit(item); };
        }
      } else if (text.startsWith('|')) {
        const table = add('table', '');
        do {
          if (!/^\|[ :|-]+$/.test(lines[i])) {
            const row = add('tr', '', table);
            for (const cell of lines[i].slice(1, -1).split(/(?<!\\)\|/)) add('td', clean(cell.trim().replaceAll('\\|', '|')), row);
          }
        } while (lines[i + 1]?.startsWith('|') && ++i);
      } else if (/^#+ /.test(text)) {
        add(text.startsWith('# ') ? 'h3' : 'h4', clean(text.replace(/^#+ /, '')));
      } else add('p', clean(text));
      if (start <= Number(line) && Number(line) <= i + 1) target = reader.lastElementChild;
    }
    reader.scrollTop = 0;
    if (target && Number(line) > 1) target.scrollIntoView({ block: 'center' });
  }
  function results() {
    const list = get('results');
    list.hidden = false;
    reader.hidden = true;
    list.replaceChildren();
    query.disabled = version.value !== ref;
    if (query.disabled) {
      const archive = document.createElement('a');
      archive.href = repo + 'tree/' + version.value + '/docs';
      archive.textContent = 'Open the documentation at ' + version.value + ' ↗';
      archive.target = '_blank';
      archive.rel = 'noopener';
      list.append(archive);
      return;
    }
    const term = query.value.toLowerCase().trim();
    const rank = item => {
      const title = item.title.toLowerCase();
      return title === term ? 0 : title.startsWith(term) ? 1 : title.includes(term) ? 2 : 3;
    };
    const catalogue = term ? [...sections, ...snippets].filter(item =>
      (item.title + ' ' + (item.terms || item.ts) + ' ' + item.path).toLowerCase().includes(term))
      .sort((a, b) => rank(a) - rank(b)) : sections.filter(item => /#L1$/.test(item.path));
    for (const item of catalogue.slice(0, 100)) {
      const row = document.createElement('button');
      row.textContent = item.title;
      const detail = document.createElement('small');
      if (item.ts) {
        detail.textContent = 'Edit snippet · ' + item.path;
        row.onclick = () => edit(item);
      } else {
        row.onclick = () => read(item.path);
        detail.textContent = item.terms.startsWith('zorzajs') && !item.terms.includes(' ') ? item.terms : item.path;
      }
      row.append(detail);
      list.append(row);
    }
    if (!list.childElementCount) list.textContent = 'No results. Try a module or method name.';
  }
  query.oninput = version.onchange = results;
  get('docs').onclick = () => { query.value = ''; version.value = ref; get('search').click(); };
  get('search').onclick = () => { results(); dialog.showModal(); };
  get('close').onclick = () => dialog.close();
  document.addEventListener('keydown', event => {
    if (dialog.open) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); run(); }
    if (event.key === '/' && event.target !== code) { event.preventDefault(); get('search').click(); }
  });
  select(example);
})();
